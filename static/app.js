'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const filter = $('#group-filter');
const joinDialog = $('#join-dialog');
const joinForm = $('#join-form');
const manageDialog = $('#manage-dialog');
const manageForm = $('#manage-form');
const members = $('#members');
const addMember = $('#add-member');
const manage = $('#manage');
const displayMode = $('#display-mode');
const statusNames = {waiting: 'В очереди', active: 'На сдаче', done: 'Сдано'};
const emptyMessages = {waiting: 'В очереди пока никого нет', active: 'Сейчас никто не сдаёт', done: 'Пока нет завершённых заявок'};
let tickets = [];
let hasLoaded = false;
let pinRequired = true;
let managing = false;
let teacherPin = '';
let myTicket = null;
let toastTimer;
let readVersion = 0;
let lastData = '';

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

function ticketNumber(id) {
  return String(id).padStart(3, '0');
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(path, body === undefined ? {cache: 'no-store'} : {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Нет связи с сервером. Попробуйте ещё раз.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Не удалось выполнить действие.');
  return result;
}

function makeCard(ticket) {
  const id = ticketNumber(ticket.id);
  const card = node('article', 'card');
  card.id = `ticket-${ticket.id}`;
  card.setAttribute('aria-label', `Талон № ${id}`);
  if (myTicket === ticket.id) card.classList.add('highlight');
  const top = node('div', 'card-top');
  const number = node('div', 'number');
  number.append(node('span', '', '№'), document.createTextNode(id));
  top.append(number, node('span', 'group', ticket.group_name));
  const bottom = node('div', 'card-bottom');
  const labs = node('div', 'labs');
  labs.setAttribute('aria-label', 'Лабораторные работы');
  for (const lab of ticket.labs) labs.append(node('span', 'lab', `ЛР №${lab}`));
  bottom.append(labs);
  if (ticket.members.length > 1) {
    const team = node('span', 'team');
    team.append(icon('users'), 'Бригада');
    bottom.append(team);
  }
  card.append(top, node('p', 'names', ticket.members.join(' · ')), bottom);
  if (managing && ticket.status !== 'done') {
    const isWaiting = ticket.status === 'waiting';
    const button = node('button', `button card-action ${isWaiting ? 'button-outline' : 'button-lime'}`,
      isWaiting ? 'Вызвать' : 'Отметить сдачу');
    button.type = 'button';
    button.setAttribute('aria-label', `${button.textContent}: талон № ${id}`);
    button.addEventListener('click', () => advance(ticket.id, isWaiting ? 'active' : 'done', button));
    card.append(button);
  }
  return card;
}

function renderGroups() {
  const previous = filter.value;
  const groups = [...new Set(tickets.map(ticket => ticket.group_name))].sort((a, b) => a.localeCompare(b, 'ru', {numeric: true}));
  filter.replaceChildren(new Option('Все группы', ''), ...groups.map(group => new Option(group, group)));
  if (groups.includes(previous)) filter.value = previous;
}

function renderBoard() {
  if (!hasLoaded) return;
  const visible = filter.value ? tickets.filter(ticket => ticket.group_name === filter.value) : tickets;
  const focusedCard = document.activeElement?.closest('.card-action')?.closest('.card')?.id;
  for (const status of Object.keys(statusNames)) {
    const list = visible.filter(ticket => ticket.status === status);
    if (status === 'done') list.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
    $(`#${status}-count`).textContent = list.length;
    const cards = list.map(makeCard);
    $(`#${status}-cards`).replaceChildren(...(cards.length ? cards : [node('p', 'empty', emptyMessages[status])]));
  }
  if (focusedCard) $(`#${focusedCard} .card-action`)?.focus({preventScroll: true});
}

function connection(online) {
  const status = $('#connection');
  status.classList.toggle('online', online);
  $('span', status).textContent = online ? 'Табло обновляется автоматически' : 'Нет связи с табло';
  const banner = $('#board-error');
  banner.hidden = online;
  if (!online) banner.textContent = 'Не удалось обновить очередь. Повторяем подключение…';
}

async function refresh() {
  const version = ++readVersion;
  try {
    const result = await api('/api/queue');
    if (version !== readVersion) return;
    pinRequired = result.pin_required;
    hasLoaded = true;
    const snapshot = JSON.stringify(result.tickets);
    if (snapshot !== lastData) {
      lastData = snapshot;
      tickets = result.tickets;
      renderGroups();
      renderBoard();
    }
    connection(true);
  } catch {
    if (version === readVersion) connection(false);
  }
}

function toast(message) {
  const element = $('#toast');
  clearTimeout(toastTimer);
  element.textContent = message;
  toastTimer = setTimeout(() => { element.textContent = ''; }, 6500);
}

function formError(form, message = '') {
  const error = $('.form-error', form);
  error.textContent = message;
  error.hidden = !message;
}

function renumberMembers() {
  const isTeam = joinForm.elements.mode.value === 'team';
  [...members.children].forEach((row, index) => {
    $('.member-label', row).textContent = isTeam ? `Имя и фамилия участника ${index + 1}` : 'Имя и фамилия';
    const remove = $('.icon-button', row);
    remove.hidden = !isTeam || members.childElementCount <= 2;
    remove.setAttribute('aria-label', `Удалить участника ${index + 1}`);
  });
  addMember.hidden = !isTeam || members.childElementCount >= 8;
}

let nextMemberId = 0;
function addMemberField() {
  const field = node('div', 'field');
  const label = node('label', 'member-label');
  const line = node('div', 'member-input');
  const input = node('input');
  input.id = `member-${++nextMemberId}`;
  label.htmlFor = input.id;
  input.type = 'text';
  input.name = 'member';
  input.required = true;
  input.minLength = 2;
  input.maxLength = 80;
  input.placeholder = 'Например, Анна Иванова';
  const remove = node('button', 'icon-button');
  remove.type = 'button';
  remove.append(icon('close'));
  remove.addEventListener('click', () => {
    const next = field.nextElementSibling || field.previousElementSibling;
    field.remove();
    renumberMembers();
    if (next) $('input', next).focus();
  });
  line.append(input, remove);
  field.append(label, line);
  members.append(field);
  renumberMembers();
  return input;
}

$('.join-trigger').addEventListener('click', () => {
  formError(joinForm);
  joinDialog.showModal();
  joinForm.elements.group.focus();
});

joinForm.addEventListener('change', event => {
  if (event.target.name !== 'mode') return;
  if (event.target.value === 'team' && members.childElementCount === 1) addMemberField();
  if (event.target.value === 'solo') [...members.children].slice(1).forEach(field => field.remove());
  renumberMembers();
});

addMember.addEventListener('click', () => addMemberField().focus());
addMemberField();

joinForm.addEventListener('submit', async event => {
  event.preventDefault();
  formError(joinForm);
  const data = new FormData(joinForm);
  const numbers = data.get('labs').trim().split(/[\s,;]+/);
  if (numbers.some(number => !/^\d{1,2}$/.test(number) || Number(number) < 1)) {
    formError(joinForm, 'Укажите номера работ от 1 до 99 через запятую или пробел.');
    joinForm.elements.labs.focus();
    return;
  }
  const submit = $('.submit', joinForm);
  submit.disabled = true;
  try {
    const ticket = await api('/api/queue', {
      group_name: data.get('group'), members: data.getAll('member'), labs: [...new Set(numbers.map(Number))],
    });
    myTicket = ticket.id;
    if (filter.value && filter.value !== ticket.group_name) filter.value = '';
    joinDialog.close();
    joinForm.reset();
    members.replaceChildren();
    addMemberField();
    toast(`Ваш талон № ${ticketNumber(ticket.id)}. Вы в очереди!`);
    await refresh();
    $(`#ticket-${ticket.id}`)?.scrollIntoView({block: 'nearest'});
  } catch (error) {
    formError(joinForm, error.message);
  } finally {
    submit.disabled = false;
  }
});

function setManaging(value) {
  managing = value;
  if (!value) teacherPin = '';
  $('span', manage).textContent = value ? 'Выйти из управления' : 'Управление очередью';
  manage.setAttribute('aria-pressed', String(value));
  renderBoard();
}

manage.addEventListener('click', () => {
  if (managing) {
    setManaging(false);
    toast('Режим управления выключен');
    return;
  }
  manageForm.reset();
  formError(manageForm);
  $('#pin-field').hidden = !pinRequired;
  manageForm.elements.pin.required = pinRequired;
  manageDialog.showModal();
  if (pinRequired) manageForm.elements.pin.focus();
});

manageForm.addEventListener('submit', async event => {
  event.preventDefault();
  formError(manageForm);
  const pin = manageForm.elements.pin.value;
  const submit = $('.submit', manageForm);
  submit.disabled = true;
  try {
    await api('/api/manage', {pin});
    teacherPin = pin;
    setManaging(true);
    manageDialog.close();
    toast('Режим управления включён');
  } catch (error) {
    formError(manageForm, error.message);
  } finally {
    submit.disabled = false;
  }
});

const pending = new Set();
async function advance(id, status, button) {
  if (pending.has(id)) return;
  pending.add(id);
  button.disabled = true;
  try {
    await api('/api/advance', {id, status, pin: teacherPin});
    toast(`Талон № ${ticketNumber(id)} · ${statusNames[status]}`);
  } catch (error) {
    toast(error.message);
  } finally {
    await refresh();
    pending.delete(id);
    button.disabled = false;
  }
}

function setDisplay(on) {
  document.body.classList.toggle('display', on);
  $('span', displayMode).textContent = on ? 'Выйти из табло' : 'Режим табло';
  displayMode.setAttribute('aria-label', $('span', displayMode).textContent);
  displayMode.setAttribute('aria-pressed', String(on));
  if (on) {
    filter.value = '';
    renderBoard();
  }
}

displayMode.setAttribute('aria-label', 'Режим табло');
displayMode.addEventListener('click', async () => {
  if (document.body.classList.contains('display')) {
    setDisplay(false);
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  } else {
    setDisplay(true);
    try { await document.documentElement.requestFullscreen?.(); } catch { /* The board also works in a regular tab. */ }
  }
});
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) setDisplay(false); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !document.fullscreenElement && document.body.classList.contains('display')) setDisplay(false);
});
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
filter.addEventListener('change', renderBoard);

refresh();
setInterval(refresh, 4000);
