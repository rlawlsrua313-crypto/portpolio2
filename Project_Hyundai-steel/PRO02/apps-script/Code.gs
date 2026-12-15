var SHEET_DEFINITIONS = [
  { name: '예산', headers: ['부서', '항목', '연간예산'] },
  {
    name: '지출',
    headers: ['ID', '일자', '부서', '항목', '금액', '내용', '작성자', '상태', '수정일시']
  },
  { name: '변경이력', headers: ['일시', '작업', '대상ID', '이전값', '새값'] }
];

var VIRTUAL_DEPARTMENTS = ['생산팀', '품질팀', '지원팀'];
var VIRTUAL_ITEMS = ['소모품', '장비', '교육', '출장'];

function setupSheets() {
  var lock = LockService.getDocumentLock();
  if (!lock) {
    throw new Error('이 함수는 Google 스프레드시트에 연결된 Apps Script에서 실행해야 합니다.');
  }
  if (!lock.tryLock(30000)) {
    throw new Error('시트 초기화 잠금을 얻지 못했습니다. 잠시 후 다시 실행해 주세요.');
  }

  try {
    var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) {
      throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
    }

    var sheets = {};
    SHEET_DEFINITIONS.forEach(function (definition) {
      sheets[definition.name] = getOrCreateSheet_(spreadsheet, definition);
    });

    var shouldSeedVirtualData =
      sheets['예산'].getLastRow() === 1 &&
      sheets['지출'].getLastRow() === 1;
    var budgetRows = shouldSeedVirtualData ? getVirtualBudgetRows_() : [];

    if (shouldSeedVirtualData) {
      sheets['예산'].getRange(2, 1, budgetRows.length, 3).setValues(budgetRows);
      var expenseRows = getVirtualExpenseRows_();
      sheets['지출'].getRange(2, 1, expenseRows.length, 9).setValues(expenseRows);
    }

    SpreadsheetApp.flush();
    var result = {
      success: true,
      seeded: shouldSeedVirtualData,
      budgetRows: budgetRows.length,
      expenseRows: shouldSeedVirtualData ? 30 : 0,
      sheets: SHEET_DEFINITIONS.map(function (definition) {
        return definition.name;
      })
    };
    Logger.log(JSON.stringify(result));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function doPost(event) {
  try {
    if (!event || !event.postData || typeof event.postData.contents !== 'string') {
      throw new Error('JSON 요청 본문이 필요합니다.');
    }

    var request;
    try {
      request = JSON.parse(event.postData.contents);
    } catch (parseError) {
      throw new Error('요청 본문은 올바른 JSON이어야 합니다.');
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new Error('요청은 JSON 객체여야 합니다.');
    }
    if (request.action === 'read') {
      var filters = normalizeReadFilters_(request.filters);
      return createJsonOutput_({
        success: true,
        data: readBudgetData_(filters)
      });
    }
    if (request.action === 'create') {
      return createJsonOutput_({
        success: true,
        data: createExpense_(request.expense)
      });
    }
    if (request.action === 'update') {
      return createJsonOutput_({
        success: true,
        data: updateExpense_(request.id, request.expense)
      });
    }
    if (request.action === 'delete') {
      return createJsonOutput_({
        success: true,
        data: deleteExpense_(request.id)
      });
    }
    throw new Error('지원하지 않는 action입니다. 현재 지원값은 read, create, update, delete입니다.');
  } catch (error) {
    var message = error && error.message ? error.message : '조회 요청을 처리하지 못했습니다.';
    Logger.log('doPost error: ' + message);
    return createJsonOutput_({
      success: false,
      error: { message: message }
    });
  }
}

function createExpense_(input) {
  var expenseInput = normalizeExpenseInput_(input);
  var lock = LockService.getDocumentLock();
  if (!lock) {
    throw new Error('이 함수는 Google 스프레드시트에 연결된 Apps Script에서 실행해야 합니다.');
  }
  if (!lock.tryLock(30000)) {
    throw new Error('저장 잠금을 얻지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }

  try {
    var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) {
      throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
    }
    var budgetSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[0]);
    var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
    var historySheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[2]);
    var budget = getBudgetForPair_(budgetSheet, expenseInput.department, expenseInput.item);
    var spentBefore = getSpentAmount_(expenseSheet, expenseInput.department, expenseInput.item);
    var now = new Date();
    var dateParts = expenseInput.date.split('-').map(Number);
    var expense = {
      id: 'EXP-' + Utilities.getUuid(),
      date: expenseInput.date,
      department: expenseInput.department,
      item: expenseInput.item,
      amount: expenseInput.amount,
      description: expenseInput.description,
      author: expenseInput.author,
      status: '정상',
      lastModified: now.toISOString()
    };
    var expenseDate = new Date(
      dateParts[0],
      dateParts[1] - 1,
      dateParts[2],
      12,
      0,
      0
    );
    var expenseRow = [
      expense.id,
      expenseDate,
      expense.department,
      expense.item,
      expense.amount,
      expense.description,
      expense.author,
      expense.status,
      now
    ];
    var historyRow = [
      now,
      '등록',
      expense.id,
      '',
      JSON.stringify(expense)
    ];
    var expenseRowNumber = expenseSheet.getLastRow() + 1;
    var historyRowNumber = historySheet.getLastRow() + 1;

    try {
      expenseSheet.getRange(expenseRowNumber, 1, 1, expenseRow.length)
        .setValues([expenseRow]);
      SpreadsheetApp.flush();
      historySheet.getRange(historyRowNumber, 1, 1, historyRow.length)
        .setValues([historyRow]);
      SpreadsheetApp.flush();
    } catch (writeError) {
      try {
        expenseSheet.getRange(expenseRowNumber, 1, 1, expenseRow.length).clearContent();
        historySheet.getRange(historyRowNumber, 1, 1, historyRow.length).clearContent();
        SpreadsheetApp.flush();
      } catch (rollbackError) {
        throw new Error(
          '등록 중 저장 오류가 발생했고 자동 복구도 실패했습니다. 대상 ID ' +
          expense.id + '를 시트에서 확인해 주세요. 원인: ' + getErrorMessage_(rollbackError)
        );
      }
      throw new Error('저장 오류로 등록을 취소했습니다: ' + getErrorMessage_(writeError));
    }

    var spentAfter = spentBefore + expense.amount;
    return {
      expense: expense,
      warning: {
        overBudget: spentAfter > budget.annualBudget,
        annualBudget: budget.annualBudget,
        spentAmount: spentAfter
      }
    };
  } finally {
    lock.releaseLock();
  }
}

function updateExpense_(id, input) {
  var expenseId = normalizeRequiredText_(id, 'ID');
  var expenseInput = normalizeExpenseInput_(input);
  var lock = LockService.getDocumentLock();
  if (!lock) {
    throw new Error('이 함수는 Google 스프레드시트에 연결된 Apps Script에서 실행해야 합니다.');
  }
  if (!lock.tryLock(30000)) {
    throw new Error('수정 잠금을 얻지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }

  try {
    var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) {
      throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
    }
    var budgetSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[0]);
    var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
    var historySheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[2]);
    var stored = findExpenseRow_(expenseSheet, expenseId);
    if (String(stored.values[7] || '').trim() !== '정상') {
      throw new Error('정상 상태의 지출만 수정할 수 있습니다.');
    }

    var previousExpense = expenseFromRow_(stored.values);
    var previousAmount = Number(stored.values[4]);
    if (!isFinite(previousAmount) || previousAmount <= 0) {
      throw new Error('기존 지출의 금액이 유효하지 않습니다.');
    }

    var budget = getBudgetForPair_(budgetSheet, expenseInput.department, expenseInput.item);
    var spentBefore = getSpentAmount_(expenseSheet, expenseInput.department, expenseInput.item);
    var sameBudgetPair =
      previousExpense.department === expenseInput.department &&
      previousExpense.item === expenseInput.item;
    var spentAfter = spentBefore + expenseInput.amount;
    if (sameBudgetPair) {
      spentAfter -= previousAmount;
    }
    var now = new Date();
    var dateParts = expenseInput.date.split('-').map(Number);
    var updatedExpense = {
      id: expenseId,
      date: expenseInput.date,
      department: expenseInput.department,
      item: expenseInput.item,
      amount: expenseInput.amount,
      description: expenseInput.description,
      author: expenseInput.author,
      status: '정상',
      lastModified: now.toISOString()
    };
    var updatedRow = [
      updatedExpense.id,
      new Date(dateParts[0], dateParts[1] - 1, dateParts[2], 12, 0, 0),
      updatedExpense.department,
      updatedExpense.item,
      updatedExpense.amount,
      updatedExpense.description,
      updatedExpense.author,
      updatedExpense.status,
      now
    ];
    var historyRow = [
      now,
      '수정',
      expenseId,
      JSON.stringify(previousExpense),
      JSON.stringify(updatedExpense)
    ];
    var historyRowNumber = historySheet.getLastRow() + 1;

    try {
      expenseSheet.getRange(stored.rowNumber, 1, 1, updatedRow.length)
        .setValues([updatedRow]);
      SpreadsheetApp.flush();
      historySheet.getRange(historyRowNumber, 1, 1, historyRow.length)
        .setValues([historyRow]);
      SpreadsheetApp.flush();
    } catch (writeError) {
      try {
        expenseSheet.getRange(stored.rowNumber, 1, 1, stored.values.length)
          .setValues([stored.values]);
        historySheet.getRange(historyRowNumber, 1, 1, historyRow.length).clearContent();
        SpreadsheetApp.flush();
      } catch (rollbackError) {
        throw new Error(
          '수정 중 저장 오류가 발생했고 자동 복구도 실패했습니다. 대상 ID ' +
          expenseId + '를 시트에서 확인해 주세요. 원인: ' + getErrorMessage_(rollbackError)
        );
      }
      throw new Error('저장 오류로 수정을 취소했습니다: ' + getErrorMessage_(writeError));
    }

    return {
      expense: updatedExpense,
      warning: {
        overBudget: spentAfter > budget.annualBudget,
        annualBudget: budget.annualBudget,
        spentAmount: spentAfter
      }
    };
  } finally {
    lock.releaseLock();
  }
}

function deleteExpense_(id) {
  var expenseId = normalizeRequiredText_(id, 'ID');
  var lock = LockService.getDocumentLock();
  if (!lock) {
    throw new Error('이 함수는 Google 스프레드시트에 연결된 Apps Script에서 실행해야 합니다.');
  }
  if (!lock.tryLock(30000)) {
    throw new Error('삭제 잠금을 얻지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }

  try {
    var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) {
      throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
    }
    var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
    var historySheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[2]);
    var stored = findExpenseRow_(expenseSheet, expenseId);
    if (String(stored.values[7] || '').trim() !== '정상') {
      throw new Error('정상 상태의 지출만 삭제할 수 있습니다.');
    }

    var previousExpense = expenseFromRow_(stored.values);
    var now = new Date();
    var updatedValues = stored.values.slice();
    updatedValues[7] = '삭제';
    updatedValues[8] = now;
    var updatedExpense = {
      id: previousExpense.id,
      date: previousExpense.date,
      department: previousExpense.department,
      item: previousExpense.item,
      amount: previousExpense.amount,
      description: previousExpense.description,
      author: previousExpense.author,
      status: '삭제',
      lastModified: now.toISOString()
    };
    var historyRow = [
      now,
      '삭제',
      expenseId,
      JSON.stringify(previousExpense),
      JSON.stringify(updatedExpense)
    ];
    var historyRowNumber = historySheet.getLastRow() + 1;

    try {
      expenseSheet.getRange(stored.rowNumber, 1, 1, updatedValues.length)
        .setValues([updatedValues]);
      SpreadsheetApp.flush();
      historySheet.getRange(historyRowNumber, 1, 1, historyRow.length)
        .setValues([historyRow]);
      SpreadsheetApp.flush();
    } catch (writeError) {
      try {
        expenseSheet.getRange(stored.rowNumber, 1, 1, stored.values.length)
          .setValues([stored.values]);
        historySheet.getRange(historyRowNumber, 1, 1, historyRow.length).clearContent();
        SpreadsheetApp.flush();
      } catch (rollbackError) {
        throw new Error(
          '삭제 중 저장 오류가 발생했고 자동 복구도 실패했습니다. 대상 ID ' +
          expenseId + '를 시트에서 확인해 주세요. 원인: ' + getErrorMessage_(rollbackError)
        );
      }
      throw new Error('저장 오류로 삭제를 취소했습니다: ' + getErrorMessage_(writeError));
    }

    return { expense: updatedExpense };
  } finally {
    lock.releaseLock();
  }
}

function findExpenseRow_(expenseSheet, expenseId) {
  var rows = readDataRows_(expenseSheet, SHEET_DEFINITIONS[1].headers.length);
  var found = null;
  rows.forEach(function (row, index) {
    if (String(row[0]) === expenseId) {
      if (found) {
        throw new Error('지출 시트에 중복된 ID가 있습니다: ' + expenseId);
      }
      found = {
        rowNumber: index + 2,
        values: row
      };
    }
  });
  if (!found) {
    throw new Error('지출을 찾을 수 없습니다: ' + expenseId);
  }
  return found;
}

function expenseFromRow_(row) {
  return {
    id: String(row[0]),
    date: normalizeSheetDate_(row[1], '지출 일자'),
    department: String(row[2] || '').trim(),
    item: String(row[3] || '').trim(),
    amount: Number(row[4]),
    description: String(row[5] || ''),
    author: String(row[6] || ''),
    status: String(row[7] || ''),
    lastModified: normalizeSheetDateTime_(row[8])
  };
}

function normalizeExpenseInput_(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('expense는 JSON 객체여야 합니다.');
  }
  var date = normalizeDateFilter_(input.date, 'date');
  if (!date) {
    throw new Error('일자를 입력해 주세요.');
  }
  if (typeof input.amount !== 'number' || !isFinite(input.amount) || input.amount <= 0) {
    throw new Error('금액은 0보다 큰 숫자여야 합니다.');
  }

  return {
    date: date,
    department: normalizeRequiredText_(input.department, '부서'),
    item: normalizeRequiredText_(input.item, '항목'),
    amount: input.amount,
    description: normalizeRequiredText_(input.description, '내용'),
    author: normalizeRequiredText_(input.author, '작성자')
  };
}

function normalizeRequiredText_(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(fieldName + '을(를) 입력해 주세요.');
  }
  return value.trim();
}

function getBudgetForPair_(budgetSheet, department, item) {
  var rows = readDataRows_(budgetSheet, SHEET_DEFINITIONS[0].headers.length);
  var match = null;
  rows.forEach(function (row) {
    if (String(row[0] || '').trim() === department &&
        String(row[1] || '').trim() === item) {
      if (match) {
        throw new Error('예산 시트에 부서·항목 조합이 중복되어 있습니다.');
      }
      var annualBudget = Number(row[2]);
      if (!isFinite(annualBudget) || annualBudget < 0) {
        throw new Error('해당 부서·항목의 연간 예산 값이 유효하지 않습니다.');
      }
      match = { annualBudget: annualBudget };
    }
  });
  if (!match) {
    throw new Error('예산 시트에 등록된 부서·항목 조합을 선택해 주세요.');
  }
  return match;
}

function getSpentAmount_(expenseSheet, department, item) {
  var rows = readDataRows_(expenseSheet, SHEET_DEFINITIONS[1].headers.length);
  return rows.reduce(function (total, row) {
    if (String(row[7] || '').trim() !== '정상' ||
        String(row[2] || '').trim() !== department ||
        String(row[3] || '').trim() !== item) {
      return total;
    }
    var amount = Number(row[4]);
    if (!isFinite(amount) || amount <= 0) {
      throw new Error('기존 지출 중 금액이 유효하지 않은 행이 있습니다.');
    }
    return total + amount;
  }, 0);
}

function getErrorMessage_(error) {
  return error && error.message ? error.message : String(error);
}

function testReadApi() {
  var response = doPost({
    postData: {
      contents: JSON.stringify({ action: 'read', filters: {} })
    }
  });
  var result = JSON.parse(response.getContent());
  if (!result.success) {
    throw new Error(result.error.message);
  }

  var filteredResponse = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'read',
        filters: { department: '생산팀', startDate: '2026-01-01', endDate: '2026-01-31' }
      })
    }
  });
  var filteredResult = JSON.parse(filteredResponse.getContent());
  if (!filteredResult.success) {
    throw new Error(filteredResult.error.message);
  }
  if (filteredResult.data.expenses.some(function (expense) {
    return expense.department !== '생산팀' ||
      expense.date < '2026-01-01' ||
      expense.date > '2026-01-31';
  })) {
    throw new Error('부서 또는 기간 필터 결과에 조건과 다른 지출이 포함되어 있습니다.');
  }

  var summary = {
    success: true,
    expenseCount: result.data.expenses.length,
    budgetCount: result.data.budgets.length,
    departmentAndDateFilteredExpenseCount: filteredResult.data.expenses.length
  };
  Logger.log(JSON.stringify(summary));
  return summary;
}

function testCreateExpense() {
  var date = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var response = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'create',
        expense: {
          date: date,
          department: VIRTUAL_DEPARTMENTS[0],
          item: VIRTUAL_ITEMS[0],
          amount: 1000,
          description: '가상 등록 API 테스트',
          author: '가상 사용자'
        }
      })
    }
  });
  var result = JSON.parse(response.getContent());
  if (!result.success) {
    throw new Error(result.error.message);
  }

  var invalidResponse = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'create',
        expense: {
          date: date,
          department: VIRTUAL_DEPARTMENTS[0],
          item: VIRTUAL_ITEMS[0],
          amount: 0,
          description: '가상 검증 테스트',
          author: '가상 사용자'
        }
      })
    }
  });
  var invalidResult = JSON.parse(invalidResponse.getContent());
  if (invalidResult.success) {
    throw new Error('0원 지출이 거부되지 않았습니다.');
  }

  var invalidPairResponse = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'create',
        expense: {
          date: date,
          department: '가상 미등록 부서',
          item: VIRTUAL_ITEMS[0],
          amount: 1000,
          description: '가상 조합 검증 테스트',
          author: '가상 사용자'
        }
      })
    }
  });
  var invalidPairResult = JSON.parse(invalidPairResponse.getContent());
  if (invalidPairResult.success) {
    throw new Error('예산 시트에 없는 부서·항목 조합이 허용되었습니다.');
  }

  var summary = {
    success: true,
    expenseId: result.data.expense.id,
    overBudget: result.data.warning.overBudget,
    rejectedInvalidAmount: true,
    rejectedUnregisteredPair: true
  };
  Logger.log(JSON.stringify(summary));
  return summary;
}

function testUpdateExpense() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) {
    throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
  }
  var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
  var rows = readDataRows_(expenseSheet, SHEET_DEFINITIONS[1].headers.length);
  var testExpense = null;
  rows.forEach(function (row) {
    var description = String(row[5] || '');
    if (String(row[7] || '').trim() === '정상' &&
        (description === '가상 등록 API 테스트' ||
         description === '가상 수정 API 테스트')) {
      testExpense = expenseFromRow_(row);
    }
  });
  if (!testExpense) {
    throw new Error('먼저 testCreateExpense()를 실행해 가상 테스트 지출을 만들어 주세요.');
  }

  var updatedDescription = '가상 수정 API 테스트';
  var response = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'update',
        id: testExpense.id,
        expense: {
          date: testExpense.date,
          department: testExpense.department,
          item: testExpense.item,
          amount: testExpense.amount,
          description: updatedDescription,
          author: testExpense.author
        }
      })
    }
  });
  var result = JSON.parse(response.getContent());
  if (!result.success) {
    throw new Error(result.error.message);
  }

  var summary = {
    success: true,
    expenseId: result.data.expense.id,
    previousDescription: testExpense.description,
    updatedDescription: result.data.expense.description,
    overBudget: result.data.warning.overBudget
  };
  Logger.log(JSON.stringify(summary));
  return summary;
}

function testDeleteExpense() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) {
    throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
  }
  var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
  var historySheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[2]);
  var rows = readDataRows_(expenseSheet, SHEET_DEFINITIONS[1].headers.length);
  var testExpense = null;
  rows.forEach(function (row) {
    if (String(row[7] || '').trim() === '정상' &&
        String(row[5] || '') === '가상 수정 API 테스트') {
      testExpense = expenseFromRow_(row);
    }
  });
  if (!testExpense) {
    throw new Error('먼저 testCreateExpense()와 testUpdateExpense()를 실행해 가상 테스트 지출을 만들어 주세요.');
  }

  var rowCountBefore = expenseSheet.getLastRow();
  var historyCountBefore = historySheet.getLastRow();
  var response = doPost({
    postData: {
      contents: JSON.stringify({
        action: 'delete',
        id: testExpense.id
      })
    }
  });
  var result = JSON.parse(response.getContent());
  if (!result.success) {
    throw new Error(result.error.message);
  }

  var stored = findExpenseRow_(expenseSheet, testExpense.id);
  var summary = {
    success: true,
    expenseId: testExpense.id,
    status: String(stored.values[7]),
    rowRetained: expenseSheet.getLastRow() === rowCountBefore,
    historyAdded: historySheet.getLastRow() === historyCountBefore + 1
  };
  if (summary.status !== '삭제' || !summary.rowRetained || !summary.historyAdded) {
    throw new Error('논리 삭제 후 행·상태·변경이력을 확인하지 못했습니다.');
  }
  Logger.log(JSON.stringify(summary));
  return summary;
}

function normalizeReadFilters_(filters) {
  if (filters === undefined || filters === null) {
    filters = {};
  }
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    throw new Error('filters는 JSON 객체여야 합니다.');
  }

  var allowedFilters = ['department', 'item', 'startDate', 'endDate'];
  Object.keys(filters).forEach(function (key) {
    if (allowedFilters.indexOf(key) === -1) {
      throw new Error('지원하지 않는 조회 필터입니다: ' + key);
    }
  });

  var normalized = {
    department: normalizeTextFilter_(filters.department, 'department'),
    item: normalizeTextFilter_(filters.item, 'item'),
    startDate: normalizeDateFilter_(filters.startDate, 'startDate'),
    endDate: normalizeDateFilter_(filters.endDate, 'endDate')
  };
  if (normalized.startDate && normalized.endDate &&
      normalized.startDate > normalized.endDate) {
    throw new Error('startDate는 endDate보다 늦을 수 없습니다.');
  }
  return normalized;
}

function normalizeTextFilter_(value, fieldName) {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  if (typeof value !== 'string') {
    throw new Error(fieldName + ' 필터는 문자열이어야 합니다.');
  }
  return value.trim();
}

function normalizeDateFilter_(value, fieldName) {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(fieldName + ' 필터는 YYYY-MM-DD 형식이어야 합니다.');
  }
  var parts = value.split('-').map(Number);
  var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (date.getUTCFullYear() !== parts[0] ||
      date.getUTCMonth() !== parts[1] - 1 ||
      date.getUTCDate() !== parts[2]) {
    throw new Error(fieldName + ' 필터에 유효한 날짜를 입력해 주세요.');
  }
  return value;
}

function readBudgetData_(filters) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) {
    throw new Error('활성 스프레드시트를 찾을 수 없습니다.');
  }

  var budgetSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[0]);
  var expenseSheet = getRequiredSheet_(spreadsheet, SHEET_DEFINITIONS[1]);
  var budgetRows = readDataRows_(budgetSheet, SHEET_DEFINITIONS[0].headers.length);
  var expenseRows = readDataRows_(expenseSheet, SHEET_DEFINITIONS[1].headers.length);
  var departments = [];
  var items = [];
  var seenDepartments = {};
  var seenItems = {};
  var budgets = [];
  var budgetKeys = {};

  budgetRows.forEach(function (row) {
    var department = String(row[0] || '').trim();
    var item = String(row[1] || '').trim();
    var annualBudget = Number(row[2]);
    if (!department || !item || !isFinite(annualBudget) || annualBudget < 0) {
      throw new Error('예산 시트에 비어 있거나 유효하지 않은 데이터가 있습니다.');
    }

    var key = JSON.stringify([department, item]);
    if (budgetKeys[key]) {
      throw new Error('예산 시트에 중복된 부서·항목 조합이 있습니다: ' + department + ' / ' + item);
    }
    budgetKeys[key] = true;
    if (!seenDepartments[department]) {
      departments.push(department);
      seenDepartments[department] = true;
    }
    if (!seenItems[item]) {
      items.push(item);
      seenItems[item] = true;
    }
    if ((!filters.department || filters.department === department) &&
        (!filters.item || filters.item === item)) {
      budgets.push({
        department: department,
        item: item,
        annualBudget: annualBudget
      });
    }
  });

  var expenses = [];
  var spentByBudgetKey = {};
  expenseRows.forEach(function (row, rowIndex) {
    if (String(row[7] || '').trim() !== '정상') {
      return;
    }

    var date = normalizeSheetDate_(row[1], '지출 시트 ' + (rowIndex + 2) + '행 일자');
    var department = String(row[2] || '').trim();
    var item = String(row[3] || '').trim();
    if ((filters.department && filters.department !== department) ||
        (filters.item && filters.item !== item) ||
        (filters.startDate && date < filters.startDate) ||
        (filters.endDate && date > filters.endDate)) {
      return;
    }

    var amount = Number(row[4]);
    if (!row[0] || !department || !item || !isFinite(amount) || amount <= 0) {
      throw new Error('지출 시트에 비어 있거나 유효하지 않은 데이터가 있습니다.');
    }
    var expense = {
      id: String(row[0]),
      date: date,
      department: department,
      item: item,
      amount: amount,
      description: String(row[5] || ''),
      author: String(row[6] || ''),
      status: '정상',
      lastModified: normalizeSheetDateTime_(row[8])
    };
    expenses.push(expense);

    var key = JSON.stringify([department, item]);
    spentByBudgetKey[key] = (spentByBudgetKey[key] || 0) + amount;
  });

  var budgetSummary = budgets.map(function (budget) {
    var key = JSON.stringify([budget.department, budget.item]);
    var spentAmount = spentByBudgetKey[key] || 0;
    return {
      department: budget.department,
      item: budget.item,
      annualBudget: budget.annualBudget,
      spentAmount: spentAmount,
      remainingBudget: budget.annualBudget - spentAmount,
      executionRate: budget.annualBudget === 0
        ? null
        : spentAmount / budget.annualBudget * 100
    };
  });

  return {
    filters: filters,
    departments: departments,
    items: items,
    expenses: expenses,
    budgets: budgetSummary
  };
}

function getRequiredSheet_(spreadsheet, definition) {
  var sheet = spreadsheet.getSheetByName(definition.name);
  if (!sheet) {
    throw new Error('필요한 시트를 찾을 수 없습니다: ' + definition.name);
  }
  if (sheet.getLastRow() === 0) {
    throw new Error('시트 "' + definition.name + '"에 헤더가 없습니다.');
  }

  var actualHeaders = sheet.getRange(1, 1, 1, definition.headers.length).getValues()[0];
  var headersMatch = definition.headers.every(function (header, index) {
    return actualHeaders[index] === header;
  });
  if (!headersMatch) {
    throw new Error('시트 "' + definition.name + '"의 헤더가 예상한 형식과 다릅니다.');
  }
  return sheet;
}

function readDataRows_(sheet, columnCount) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return [];
  }
  return sheet.getRange(2, 1, lastRow - 1, columnCount).getValues();
}

function normalizeSheetDate_(value, fieldName) {
  var date;
  if (value && typeof value.getTime === 'function') {
    var timestamp = value.getTime();
    if (isFinite(timestamp)) {
      return Utilities.formatDate(new Date(timestamp), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
  }
  if (typeof value === 'number' && isFinite(value)) {
    date = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
    return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  if (typeof value === 'string') {
    var normalizedValue = value.trim();
    var localizedDate = normalizedValue.match(/^(\d{4})[./]\s*(\d{1,2})[./]\s*(\d{1,2})\.?$/);
    if (localizedDate) {
      var year = Number(localizedDate[1]);
      var month = Number(localizedDate[2]);
      var day = Number(localizedDate[3]);
      var localDate = new Date(Date.UTC(year, month - 1, day));
      if (localDate.getUTCFullYear() === year &&
          localDate.getUTCMonth() === month - 1 &&
          localDate.getUTCDate() === day) {
        return [
          String(year).padStart(4, '0'),
          String(month).padStart(2, '0'),
          String(day).padStart(2, '0')
        ].join('-');
      }
    }

    var dateOnly = normalizedValue.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
      return normalizeDateFilter_(dateOnly, fieldName);
    }
    date = new Date(normalizedValue);
    if (!isNaN(date.getTime())) {
      return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
  }
  throw new Error(fieldName + ' 값이 유효한 날짜가 아닙니다.');
}

function normalizeSheetDateTime_(value) {
  if (value && typeof value.getTime === 'function' && isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (value === undefined || value === null || value === '') {
    return '';
  }
  return String(value);
}

function createJsonOutput_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet_(spreadsheet, definition) {
  var sheet = spreadsheet.getSheetByName(definition.name);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(definition.name);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, definition.headers.length).setValues([definition.headers]);
    return sheet;
  }

  var actualHeaders = sheet.getRange(1, 1, 1, definition.headers.length).getValues()[0];
  var headersMatch = definition.headers.every(function (header, index) {
    return actualHeaders[index] === header;
  });
  if (!headersMatch) {
    throw new Error(
      '시트 "' + definition.name + '"의 첫 행이 예상한 헤더와 다릅니다. 데이터를 확인하고 헤더를 맞춘 뒤 다시 실행해 주세요.'
    );
  }
  return sheet;
}

function getVirtualBudgetRows_() {
  var annualBudgets = [
    [520000, 900000, 350000, 700000],
    [680000, 750000, 420000, 840000],
    [450000, 980000, 380000, 620000]
  ];
  var rows = [];

  VIRTUAL_DEPARTMENTS.forEach(function (department, departmentIndex) {
    VIRTUAL_ITEMS.forEach(function (item, itemIndex) {
      rows.push([
        department,
        item,
        annualBudgets[departmentIndex][itemIndex]
      ]);
    });
  });
  return rows;
}

function getVirtualExpenseRows_() {
  var amounts = [
    125000, 240000, 86000, 175000, 315000,
    95000, 210000, 145000, 390000, 110000
  ];
  var rows = [];

  for (var index = 0; index < 30; index += 1) {
    var month = index % 12;
    var day = (index * 3) % 27 + 1;
    var date = new Date(2026, month, day);
    var modifiedAt = new Date(2026, month, day, 12, 0, 0);
    var paddedId = ('00' + (index + 1)).slice(-3);
    rows.push([
      'EXP-2026-' + paddedId,
      date,
      VIRTUAL_DEPARTMENTS[index % VIRTUAL_DEPARTMENTS.length],
      VIRTUAL_ITEMS[(index * 3) % VIRTUAL_ITEMS.length],
      amounts[index % amounts.length],
      '가상 지출 내역 ' + (index + 1),
      '가상 사용자' + (index % 5 + 1),
      '정상',
      modifiedAt
    ]);
  }
  return rows;
}
