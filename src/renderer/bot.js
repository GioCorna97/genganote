(function () {
  'use strict';

  var api = window.api;
  var isPill = new URLSearchParams(location.search).get('mode') === 'pill';
  var body = document.body;
  var $ = function (id) { return document.getElementById(id); };

  // Mascotte del bot: robottino originale in SVG (capsula menta, un occhio, antenna).
  // Per usare un'immagine tua, sostituisci questa funzione con un <img class="art ghost" src="assets/...">.
  function art() {
    return '<svg class="art" viewBox="0 0 44 44" aria-hidden="true">' +
      '<line x1="22" y1="11" x2="22" y2="5" stroke="#5B3FA8" stroke-width="2" stroke-linecap="round"/>' +
      '<circle class="tip" cx="22" cy="5" r="2.4" fill="#FFD36B"/>' +
      '<rect x="6" y="11" width="32" height="24" rx="12" fill="#5FE3BE" stroke="#2FBF9A" stroke-width="1.5"/>' +
      '<rect x="11" y="15" width="22" height="13" rx="6.5" fill="#1B1236"/>' +
      '<circle cx="22" cy="21.5" r="4.6" fill="#F4F1FF"/><circle cx="22.8" cy="21.8" r="2.2" fill="#6D3FE0"/>' +
      '<rect x="13" y="35" width="6" height="3.5" rx="1.7" fill="#6D3FE0"/>' +
      '<rect x="25" y="35" width="6" height="3.5" rx="1.7" fill="#6D3FE0"/>' +
      '</svg>';
  }

  // La modalità nasconde via CSS l'elemento dell'altra finestra; ogni finestra disegna la propria copia.
  if (isPill) {
    body.classList.add('mode-pill');
    $('pillArt').innerHTML = art('p');
  } else {
    body.classList.add('mode-bot');
    $('stageArt').innerHTML = art('b');
  }

  var bubble = $('bubble');
  var bubbleTxt = $('bubbleTxt');
  var narr = $('narr');
  var tag = $('tag');
  var timer = $('timer');
  var pauseBtn = $('pause');
  var stopBtn = $('stop');
  var artEl = document.querySelector('.art');

  var TAGS = { paused: 'In pausa', done: 'Fatto ✓', error: 'Errore' };
  var pending = null;
  var swapTimer = null;

  function setState(state) {
    if (!state) state = 'working';
    ['working', 'paused', 'done', 'error'].forEach(function (s) {
      body.classList.toggle(s, s === state);
    });
    var label = TAGS[state] || '';
    if (tag) { tag.textContent = label; tag.hidden = !label; }
    if (pauseBtn) pauseBtn.textContent = state === 'paused' ? '▶ Riprendi' : '⏸ Pausa';
  }

  // Il fumetto sfuma (opacità) e poi cambia testo: l'ultimo testo è quello che resta.
  function applyText() {
    bubbleTxt.textContent = pending;
    if (narr) narr.textContent = pending;
    bubble.classList.remove('swap');
    swapTimer = null;
  }

  function say(text) {
    text = String(text == null ? '' : text).trim();
    if (!text) {
      bubble.classList.add('empty');
      if (narr) narr.textContent = '';
      return;
    }
    bubble.classList.remove('empty');
    if (bubbleTxt.textContent === text) return;
    if (narr) narr.textContent = text;
    pending = text;
    if (bubbleTxt.textContent && !swapTimer) {
      bubble.classList.add('swap');
      swapTimer = setTimeout(applyText, 180);
    } else {
      if (swapTimer) clearTimeout(swapTimer);
      applyText();
    }
  }

  function squish() {
    if (!artEl) return;
    artEl.classList.remove('squish');
    void artEl.getBoundingClientRect();
    artEl.classList.add('squish');
  }

  var timerId = null;
  var startedAt = null;
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function tickTimer() {
    if (!timer) return;
    var s = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
    timer.textContent = pad(Math.floor(s / 60)) + ':' + pad(s % 60);
  }
  function showTimer(t) {
    startedAt = t || Date.now();
    if (timerId) clearInterval(timerId);
    tickTimer();
    timerId = setInterval(tickTimer, 1000);
  }

  // Eventi dal processo principale.
  api.on('bot:say', function (p) { say(p && p.text); });
  api.on('bot:state', function (p) { setState(p && p.state); });
  api.on('bot:click', function () { if (!isPill) squish(); });
  api.on('bot:layout', function (p) {
    body.classList.toggle('flip-x', !!(p && p.flipX));
    body.classList.toggle('bubble-up', !!(p && p.bubbleUp));
  });
  api.on('bot:show', function (p) { if (isPill) showTimer(p && p.startedAt); });

  // Pulsanti della pill (solo in quella finestra).
  if (pauseBtn) {
    pauseBtn.addEventListener('click', function () {
      api.send('bot:pause', !body.classList.contains('paused'));
    });
  }
  if (stopBtn) {
    stopBtn.addEventListener('click', function () { api.send('bot:stop'); });
  }

  setState('working');
})();
