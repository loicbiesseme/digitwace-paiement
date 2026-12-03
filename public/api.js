// Page de test de l'API. Tout contenu reçu est affiché par textContent : aucune injection HTML.
import { TEMPLATES, TESTS } from '/api-tests.js';

const $ = (selector) => document.querySelector(selector);

function el(tag, { text, ...attributes } = {}, ...children) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

let failureEnabled = false;
let busy = false;
let current = TESTS[0];
const results = new Map(); // id du test -> { passed, nodes, values }
const typed = new Map(); // id du test -> valeurs saisies

// ---------- Envoi ----------

async function send({ method, path, headers = {}, body, anonymous }) {
  const started = performance.now();
  const response = await fetch(path, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : body,
    credentials: anonymous ? 'omit' : 'same-origin',
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    statusText: response.statusText,
    ms: Math.round(performance.now() - started),
    size: new TextEncoder().encode(text).length,
    headers: [...response.headers],
    text,
    json,
  };
}

const fill = (text, vars) => text.replace(/\{\{(\w+)\}\}/g, (match, name) => vars[name] ?? match);

/** Transforme une étape déclarée en requête concrète. */
function prepare(step, vars = {}) {
  return {
    method: step.method,
    path: fill(step.path, vars),
    headers: step.headers ?? {},
    body: step.body === undefined ? undefined : fill(JSON.stringify(step.body, null, 2), vars),
    anonymous: step.anonymous,
  };
}

// ---------- Affichage ----------

function jsonBlock(text) {
  const pre = el('pre');
  let source = text;
  try {
    source = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Pas du JSON : affiché tel quel.
  }
  const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?/g;
  let end = 0;
  for (const match of source.matchAll(token)) {
    pre.append(source.slice(end, match.index));
    const [whole, string, colon, literal] = match;
    const kind = string ? (colon ? 'j-key' : 'j-string') : literal ? 'j-literal' : 'j-number';
    pre.append(el('span', { class: kind, text: string ?? whole }), colon ?? '');
    end = match.index + whole.length;
  }
  pre.append(source.slice(end));
  return pre;
}

const requestText = (request) => [
  `${request.method} ${request.path}`,
  ...Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`),
  request.anonymous ? 'Cookie : aucun' : 'Cookie : session du navigateur (HttpOnly)',
].join('\n');

const badge = (response) =>
  el('span', { class: `badge ${response.status < 400 ? 'ok' : 'ko'}`, text: `${response.status} ${response.statusText}` });

function responseNodes(response) {
  return [
    el('h4', { text: 'Réponse' }),
    el('p', { class: 'meta' }, badge(response), el('span', { text: `${response.ms} ms` }), el('span', { text: `${response.size} octets` })),
    response.text ? jsonBlock(response.text) : el('p', { class: 'muted', text: 'Corps vide.' }),
    el('h4', { text: 'En-têtes de la réponse' }),
    el('pre', { text: response.headers.map(([name, value]) => `${name}: ${value}`).join('\n') }),
  ];
}

function checkList(checks) {
  return el('ul', { class: 'checks' }, ...checks.map((c) => el('li', { class: c.passed ? 'ok' : 'ko', text: `${c.passed ? '✔' : '✘'} ${c.label}` })));
}

/** Carte repliable d'une requête, avant (aperçu) ou après son envoi. */
function card({ name, request, response, checks = [] }) {
  const passed = checks.every((c) => c.passed);
  const summary = el('summary', {},
    ...(response ? [el('span', { class: `mark ${passed ? 'ok' : 'ko'}`, text: passed ? '✔' : '✘' })] : []),
    el('span', { class: 'verb', text: request.method }),
    el('span', { class: 'url', text: request.path }),
    ...(response ? [badge(response), el('span', { class: 'muted', text: `${response.ms} ms` })] : []),
    el('span', { class: 'step-name', text: name }),
  );
  const inside = el('div', { class: 'inside' });
  if (checks.length && response) inside.append(el('h4', { text: 'Vérifications' }), checkList(checks));
  inside.append(el('h4', { text: 'Requête' }), el('pre', { text: requestText(request) }));
  if (request.body !== undefined) inside.append(jsonBlock(request.body));
  if (response) inside.append(...responseNodes(response));
  const open = el('button', { type: 'button', class: 'secondary', text: 'Ouvrir dans l\'éditeur' });
  open.addEventListener('click', () => openEditor(request));
  inside.append(open);
  const details = el('details', {}, summary, inside);
  if (!passed && response) details.open = true;
  return details;
}

// ---------- Exécution d'un test ----------

function valuesOf(test) {
  const saved = typed.get(test.id) ?? {};
  return Object.fromEntries(test.params.map((p) => [p.key, saved[p.key] ? Number(saved[p.key]) : p.value]));
}

async function execute(test) {
  const vars = { password: `test-${randomHex(8)}` };
  const nodes = [];
  let passed = true;
  const evaluate = (checks, subject) => checks.map((c) => {
    const ok = Boolean(c.test(subject, vars));
    passed &&= ok;
    return { label: c.label, passed: ok };
  });

  try {
    for (const step of test.steps(valuesOf(test))) {
      if (step.parallel) {
        const requests = step.parallel.map((s) => prepare(s, vars));
        const responses = await Promise.all(requests.map(send));
        // Les variables sont mises à jour avant les vérifications qui portent sur le groupe.
        const groupChecks = evaluate(step.checks, responses);
        Object.assign(vars, step.save?.(responses));
        nodes.push(el('p', { class: 'meta' }, el('span', { text: step.name })), checkList(groupChecks));
        requests.forEach((request, i) => nodes.push(card({ name: step.parallel[i].name, request, response: responses[i] })));
      } else {
        const request = prepare(step, vars);
        const response = await send(request);
        const checks = evaluate(step.checks, response);
        Object.assign(vars, step.save?.(response));
        nodes.push(card({ name: step.name, request, response, checks }));
      }
    }
  } catch {
    passed = false;
    nodes.push(el('p', { class: 'ko', text: 'Le serveur est injoignable. Réessayez.' }));
  }
  results.set(test.id, { passed, nodes });
}

function preview(test) {
  return test.steps(valuesOf(test)).flatMap((step) =>
    (step.parallel ?? [step]).map((s) => card({ name: s.name, request: prepare(s) })));
}

// ---------- Interface ----------

function renderMenu() {
  const menu = $('#menu');
  const groups = Map.groupBy ? Map.groupBy(TESTS, (t) => t.group) : TESTS.reduce((map, t) => map.set(t.group, [...(map.get(t.group) ?? []), t]), new Map());
  const item = (title, mark, markClass, selected, onClick) => {
    const button = el('button', { type: 'button', class: 'item', 'aria-current': String(selected) },
      el('span', { class: `mark ${markClass}`, text: mark }), el('span', { text: title }));
    button.addEventListener('click', onClick);
    return button;
  };
  const nodes = [];
  for (const [group, tests] of groups) {
    nodes.push(el('h3', { text: group }));
    for (const test of tests) {
      const result = results.get(test.id);
      nodes.push(item(test.title, result ? (result.passed ? '✔' : '✘') : '▶', result ? (result.passed ? 'ok' : 'ko') : '',
        current === test, () => select(test)));
    }
  }
  nodes.push(el('h3', { text: 'Éditeur' }), item('Requête libre', '✎', '', current === null, () => openEditor()));
  menu.replaceChildren(...nodes);
}

function renderSteps() {
  const result = results.get(current.id);
  const verdict = $('#verdict');
  verdict.hidden = !result;
  if (result) {
    verdict.className = result.passed ? 'ok' : 'ko';
    verdict.textContent = result.passed ? 'Test réussi' : 'Test en échec';
  }
  $('#steps').replaceChildren(...(result ? result.nodes : preview(current)));
}

function select(test) {
  current = test;
  $('#test-view').hidden = false;
  $('#editor-view').hidden = true;
  $('#test-title').textContent = test.title;
  $('#test-goal').textContent = test.goal;
  const blocked = Boolean(test.needsFailure) && !failureEnabled;
  $('#test-warning').hidden = !blocked;

  const saved = typed.get(test.id) ?? {};
  const fields = test.params.map((p) => {
    const input = el('input', { name: p.key, type: 'number', step: '1', min: '0', placeholder: `ex. ${p.value}` });
    input.value = saved[p.key] ?? '';
    input.addEventListener('input', () => {
      typed.set(test.id, { ...typed.get(test.id), [p.key]: input.value });
      results.delete(test.id);
      renderMenu();
      renderSteps();
    });
    return el('label', { text: p.label }, input);
  });
  const run = el('button', { text: 'Lancer ce test' });
  run.disabled = blocked || busy;
  $('#params').replaceChildren(...fields, run);
  renderMenu();
  renderSteps();
}

async function whileBusy(action) {
  if (busy) return;
  busy = true;
  const buttons = () => [$('#run-all'), $('#params button')].filter(Boolean);
  buttons().forEach((b) => (b.disabled = true));
  try {
    await action();
  } finally {
    busy = false;
    if (current) select(current);
    $('#run-all').disabled = false;
    await showSession();
  }
}

$('#params').addEventListener('submit', (event) => {
  event.preventDefault();
  const test = current;
  whileBusy(() => execute(test));
});

$('#run-all').addEventListener('click', () => whileBusy(async () => {
  const runnable = TESTS.filter((t) => !t.needsFailure || failureEnabled);
  results.clear();
  let done = 0;
  for (const test of runnable) {
    $('#summary').textContent = `En cours : ${++done} sur ${runnable.length}`;
    await execute(test);
    renderMenu();
  }
  const passed = runnable.filter((t) => results.get(t.id).passed).length;
  const skipped = TESTS.length - runnable.length;
  $('#summary').textContent = `${passed} test(s) réussi(s) sur ${runnable.length}${skipped ? `, ${skipped} ignoré(s)` : ''}`;
}));

// ---------- Éditeur de requêtes libres ----------

const editor = $('#editor').elements;

function applyTemplate() {
  const template = TEMPLATES[editor.template.value];
  editor.method.value = template.method;
  editor.path.value = template.path;
  editor.headers.value = template.key ? `Idempotency-Key: libre-${randomHex(6)}` : '';
  editor.body.value = template.body ? JSON.stringify(template.body, null, 2) : '';
  editor.anonymous.checked = false;
  $('#response').replaceChildren();
}

function openEditor(request) {
  current = null;
  $('#test-view').hidden = true;
  $('#editor-view').hidden = false;
  if (request) {
    editor.template.selectedIndex = -1; // la requête vient d'un test, plus d'un modèle
    editor.method.value = request.method;
    editor.path.value = request.path;
    editor.headers.value = Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`).join('\n');
    editor.body.value = request.body ?? '';
    editor.anonymous.checked = Boolean(request.anonymous);
    $('#response').replaceChildren();
    $('#editor-view').scrollIntoView();
  }
  renderMenu();
}

editor.template.append(...TEMPLATES.map((t, i) => el('option', { value: i, text: t.title })));
editor.template.addEventListener('change', applyTemplate);
applyTemplate();

$('#editor').addEventListener('submit', (event) => {
  event.preventDefault();
  whileBusy(async () => {
    const output = $('#response');
    const path = editor.path.value.trim();
    if (!path.startsWith('/') || path.startsWith('//')) {
      return output.replaceChildren(el('p', { class: 'ko', text: 'L\'URL doit commencer par un seul « / ».' }));
    }
    const headers = {};
    for (const line of editor.headers.value.split('\n')) {
      const separator = line.indexOf(':');
      if (separator > 0) headers[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
    }
    try {
      const response = await send({
        method: editor.method.value,
        path,
        headers,
        body: editor.body.value.trim() || undefined,
        anonymous: editor.anonymous.checked,
      });
      output.replaceChildren(...responseNodes(response));
    } catch {
      output.replaceChildren(el('p', { class: 'ko', text: 'Envoi impossible : serveur injoignable ou en-tête invalide.' }));
    }
  });
});

// ---------- Démarrage ----------

async function showSession() {
  try {
    const response = await fetch('/me');
    $('#session').textContent = response.ok ? (await response.json()).username : 'aucune';
  } catch {
    $('#session').textContent = 'serveur injoignable';
  }
}

try {
  failureEnabled = (await (await fetch('/config')).json()).failureSimulation;
} catch {
  failureEnabled = false;
}
select(current);
await showSession();
