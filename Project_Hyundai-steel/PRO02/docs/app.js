(function () {
  'use strict';

  var currencyFormatter = new Intl.NumberFormat('ko-KR', {
    maximumFractionDigits: 2
  });
  var percentFormatter = new Intl.NumberFormat('ko-KR', {
    maximumFractionDigits: 1
  });

  document.addEventListener('DOMContentLoaded', initialize);

  function initialize() {
    var config = window.APP_CONFIG || {};
    var scriptUrl = typeof config.scriptUrl === 'string' ? config.scriptUrl.trim() : '';
    var filterForm = document.getElementById('filterForm');
    var expenseForm = document.getElementById('expenseForm');
    var submitButton = document.getElementById('applyFilters');
    var expenseSubmitButton = document.getElementById('submitExpense');
    var editDialog = document.getElementById('editDialog');
    var editForm = document.getElementById('editForm');
    var saveEditButton = document.getElementById('saveEdit');
    var configNotice = document.getElementById('configNotice');

    setDefaultEntryDate();
    filterForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var filters = getFilters();
      if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
        setStatus('시작일은 종료일보다 늦을 수 없습니다.', 'error');
        return;
      }
      loadData(scriptUrl, filters, submitButton);
    });

    expenseForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!expenseForm.reportValidity()) {
        return;
      }
      submitExpense(scriptUrl, expenseForm, expenseSubmitButton, submitButton);
    });

    editForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!editForm.reportValidity()) {
        return;
      }
      submitEdit(scriptUrl, editDialog, editForm, saveEditButton, submitButton);
    });

    document.getElementById('cancelEdit').addEventListener('click', function () {
      editDialog.close();
    });

    filterForm.addEventListener('reset', function () {
      window.setTimeout(function () {
        loadData(scriptUrl, {}, submitButton);
      }, 0);
    });

    if (!scriptUrl) {
      configNotice.hidden = false;
      submitButton.disabled = true;
      expenseSubmitButton.disabled = true;
      setStatus('Apps Script 주소를 설정하면 예산 데이터를 조회할 수 있습니다.', 'error');
      return;
    }

    loadData(scriptUrl, {}, submitButton);
  }

  function getFilters() {
    return {
      department: document.getElementById('departmentFilter').value,
      item: document.getElementById('itemFilter').value,
      startDate: document.getElementById('startDateFilter').value,
      endDate: document.getElementById('endDateFilter').value
    };
  }

  async function loadData(scriptUrl, filters, submitButton) {
    submitButton.disabled = true;
    setStatus('데이터를 불러오는 중입니다.', 'loading');

    try {
      var data = await postJson(scriptUrl, { action: 'read', filters: filters });

      renderOptions(
        document.getElementById('departmentFilter'),
        data.departments,
        '전체 부서'
      );
      renderOptions(
        document.getElementById('itemFilter'),
        data.items,
        '전체 항목'
      );
      renderOptions(
        document.getElementById('entryDepartment'),
        data.departments,
        '부서를 선택하세요'
      );
      renderOptions(
        document.getElementById('entryItem'),
        data.items,
        '항목을 선택하세요'
      );
      renderOptions(
        document.getElementById('editDepartment'),
        data.departments,
        '부서를 선택하세요'
      );
      renderOptions(
        document.getElementById('editItem'),
        data.items,
        '항목을 선택하세요'
      );
      renderBudgets(data.budgets);
      renderExpenses(data.expenses);
      setStatus(
        '조회 완료 · 지출 ' + data.expenses.length + '건',
        'success'
      );
      return { data: data };
    } catch (error) {
      var message = error && error.message ? error.message : '알 수 없는 오류가 발생했습니다.';
      setStatus('조회 실패: ' + message, 'error');
      return { error: message };
    } finally {
      submitButton.disabled = false;
    }
  }

  async function submitExpense(scriptUrl, form, submitButton, refreshButton) {
    var expense = {
      date: document.getElementById('entryDate').value,
      department: document.getElementById('entryDepartment').value,
      item: document.getElementById('entryItem').value,
      amount: Number(document.getElementById('entryAmount').value),
      description: document.getElementById('entryDescription').value,
      author: document.getElementById('entryAuthor').value
    };

    submitButton.disabled = true;
    setStatus('지출을 등록하고 변경이력을 기록하는 중입니다.', 'loading');
    try {
      var created = await postJson(scriptUrl, {
        action: 'create',
        expense: expense
      });
      form.reset();
      setDefaultEntryDate();

      var refreshed = await loadData(scriptUrl, getFilters(), refreshButton);
      if (refreshed.error) {
        setStatus('등록은 완료됐지만 목록을 갱신하지 못했습니다: ' + refreshed.error, 'error');
        return;
      }
      if (created.warning && created.warning.overBudget) {
        setStatus(
          '등록 완료: 예산 초과 · 집행액 ' +
          formatCurrency(created.warning.spentAmount) +
          ' / 연간 예산 ' + formatCurrency(created.warning.annualBudget),
          'error'
        );
      } else {
        setStatus('지출 등록 및 변경이력 기록 완료 · ID ' + created.expense.id, 'success');
      }
    } catch (error) {
      var message = error && error.message ? error.message : '알 수 없는 오류가 발생했습니다.';
      setStatus('등록 실패: ' + message, 'error');
    } finally {
      submitButton.disabled = false;
    }
  }

  async function postJson(scriptUrl, payload) {
    var response = await fetch(scriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(payload)
    });

    var result;
    try {
      result = await response.json();
    } catch (parseError) {
      throw new Error('서버 응답을 JSON으로 읽을 수 없습니다.');
    }
    if (!response.ok) {
      throw new Error('서버 요청이 실패했습니다 (HTTP ' + response.status + ').');
    }
    if (!result || result.success !== true || !result.data) {
      var errorMessage = result && result.error && result.error.message
        ? result.error.message
        : '요청을 처리하지 못했습니다.';
      throw new Error(errorMessage);
    }
    return result.data;
  }

  function openEditDialog(expense) {
    document.getElementById('editId').value = expense.id;
    document.getElementById('editDate').value = expense.date;
    document.getElementById('editDepartment').value = expense.department;
    document.getElementById('editItem').value = expense.item;
    document.getElementById('editAmount').value = expense.amount;
    document.getElementById('editDescription').value = expense.description;
    document.getElementById('editAuthor').value = expense.author;
    document.getElementById('editDialog').showModal();
  }

  async function submitEdit(scriptUrl, dialog, form, submitButton, refreshButton) {
    var expenseId = document.getElementById('editId').value;
    var expense = {
      date: document.getElementById('editDate').value,
      department: document.getElementById('editDepartment').value,
      item: document.getElementById('editItem').value,
      amount: Number(document.getElementById('editAmount').value),
      description: document.getElementById('editDescription').value,
      author: document.getElementById('editAuthor').value
    };

    submitButton.disabled = true;
    setStatus('지출을 수정하고 변경이력을 기록하는 중입니다.', 'loading');
    try {
      var updated = await postJson(scriptUrl, {
        action: 'update',
        id: expenseId,
        expense: expense
      });
      dialog.close();

      var refreshed = await loadData(scriptUrl, getFilters(), refreshButton);
      if (refreshed.error) {
        setStatus('수정은 완료됐지만 목록을 갱신하지 못했습니다: ' + refreshed.error, 'error');
        return;
      }
      if (updated.warning && updated.warning.overBudget) {
        setStatus(
          '수정 완료: 예산 초과 · 집행액 ' +
          formatCurrency(updated.warning.spentAmount) +
          ' / 연간 예산 ' + formatCurrency(updated.warning.annualBudget),
          'error'
        );
      } else {
        setStatus('지출 수정 및 변경이력 기록 완료 · ID ' + updated.expense.id, 'success');
      }
    } catch (error) {
      var message = error && error.message ? error.message : '알 수 없는 오류가 발생했습니다.';
      setStatus('수정 실패: ' + message, 'error');
    } finally {
      submitButton.disabled = false;
    }
  }

  function setDefaultEntryDate() {
    var date = new Date();
    var year = String(date.getFullYear()).padStart(4, '0');
    var month = String(date.getMonth() + 1).padStart(2, '0');
    var day = String(date.getDate()).padStart(2, '0');
    document.getElementById('entryDate').value = [year, month, day].join('-');
  }

  function renderOptions(select, values, placeholder) {
    var currentValue = select.value;
    select.replaceChildren();
    appendOption(select, '', placeholder);
    (Array.isArray(values) ? values : []).forEach(function (value) {
      appendOption(select, value, value);
    });
    if (Array.isArray(values) && values.indexOf(currentValue) !== -1) {
      select.value = currentValue;
    }
  }

  function appendOption(select, value, label) {
    var option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }

  function renderBudgets(budgets) {
    var body = document.getElementById('budgetRows');
    var rows = Array.isArray(budgets) ? budgets : [];
    body.replaceChildren();
    document.getElementById('budgetCount').textContent = rows.length + '개 항목';

    if (rows.length === 0) {
      appendEmptyRow(body, 6, '조회된 예산이 없습니다.');
      return;
    }

    rows.forEach(function (budget) {
      var row = document.createElement('tr');
      var overBudget = Number(budget.spentAmount) > Number(budget.annualBudget);
      if (overBudget) {
        row.classList.add('over-budget');
      }
      appendCell(row, budget.department);
      appendCell(row, budget.item);
      appendCell(row, formatCurrency(budget.annualBudget), 'numeric');
      appendCell(row, formatCurrency(budget.spentAmount), 'numeric');
      appendCell(row, formatCurrency(budget.remainingBudget), 'numeric');
      appendCell(row, formatRate(budget.executionRate), 'numeric');
      body.appendChild(row);
    });
  }

  function renderExpenses(expenses) {
    var body = document.getElementById('expenseRows');
    var rows = Array.isArray(expenses) ? expenses.slice() : [];
    rows.sort(function (left, right) {
      return String(right.date).localeCompare(String(left.date)) ||
        String(right.id).localeCompare(String(left.id));
    });
    body.replaceChildren();
    document.getElementById('expenseCount').textContent = rows.length + '건';

    if (rows.length === 0) {
      appendEmptyRow(body, 7, '조건에 맞는 지출이 없습니다.');
      return;
    }

    rows.forEach(function (expense) {
      var row = document.createElement('tr');
      appendCell(row, expense.date);
      appendCell(row, expense.department);
      appendCell(row, expense.item);
      appendCell(row, formatCurrency(expense.amount), 'numeric');
      appendCell(row, expense.description || '—');
      appendCell(row, expense.author || '—', 'muted');
      var actionCell = document.createElement('td');
      var editButton = document.createElement('button');
      editButton.className = 'button button-small';
      editButton.type = 'button';
      editButton.textContent = '수정';
      editButton.setAttribute('aria-label', '지출 ' + expense.id + ' 수정');
      editButton.addEventListener('click', function () {
        openEditDialog(expense);
      });
      actionCell.appendChild(editButton);

      var deleteButton = document.createElement('button');
      deleteButton.className = 'button button-small button-danger';
      deleteButton.type = 'button';
      deleteButton.textContent = '삭제';
      deleteButton.setAttribute('aria-label', '지출 ' + expense.id + ' 삭제');
      deleteButton.addEventListener('click', function () {
        deleteExpense(expense.id);
      });
      actionCell.appendChild(deleteButton);
      row.appendChild(actionCell);
      body.appendChild(row);
    });
  }

  async function deleteExpense(expenseId) {
    if (!window.confirm('이 지출을 삭제 상태로 변경할까요? 시트에서 행을 지우지는 않습니다.')) {
      return;
    }

    var config = window.APP_CONFIG || {};
    var scriptUrl = typeof config.scriptUrl === 'string' ? config.scriptUrl.trim() : '';
    var refreshButton = document.getElementById('applyFilters');
    setStatus('지출을 삭제 상태로 변경하고 변경이력을 기록하는 중입니다.', 'loading');
    try {
      await postJson(scriptUrl, {
        action: 'delete',
        id: expenseId
      });
      var refreshed = await loadData(scriptUrl, getFilters(), refreshButton);
      if (refreshed.error) {
        setStatus('삭제는 완료됐지만 목록을 갱신하지 못했습니다: ' + refreshed.error, 'error');
        return;
      }
      setStatus('지출을 삭제 상태로 변경했고 변경이력에 기록했습니다 · ID ' + expenseId, 'success');
    } catch (error) {
      var message = error && error.message ? error.message : '알 수 없는 오류가 발생했습니다.';
      setStatus('삭제 실패: ' + message, 'error');
    }
  }

  function appendCell(row, value, className) {
    var cell = document.createElement('td');
    cell.textContent = value === undefined || value === null ? '' : String(value);
    if (className) {
      cell.classList.add(className);
    }
    row.appendChild(cell);
  }

  function appendEmptyRow(body, columnCount, message) {
    var row = document.createElement('tr');
    var cell = document.createElement('td');
    cell.className = 'empty-cell';
    cell.colSpan = columnCount;
    cell.textContent = message;
    row.appendChild(cell);
    body.appendChild(row);
  }

  function formatCurrency(value) {
    var amount = Number(value);
    return Number.isFinite(amount) ? currencyFormatter.format(amount) + '원' : '—';
  }

  function formatRate(value) {
    var rate = Number(value);
    if (value === null || value === undefined || !Number.isFinite(rate)) {
      return '해당 없음';
    }
    return percentFormatter.format(rate) + '%';
  }

  function setStatus(message, state) {
    var status = document.getElementById('pageStatus');
    status.textContent = message;
    if (state) {
      status.dataset.state = state;
    } else {
      delete status.dataset.state;
    }
  }
})();
