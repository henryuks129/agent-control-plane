// Puts the visitor's system first among the downloads. The page works without
// this file: every build is listed, in a fixed order.
//
// It suggests a system, never a processor: browsers on Apple silicon still
// say "Intel", so the page offers both Mac builds and says how to check.
(function () {
  'use strict';
  var NAMES = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };

  function system() {
    var agent = navigator.userAgent || '';
    if (/iPhone|iPad|iPod|Android|CrOS/.test(agent)) return null;
    // An iPad says it is a Mac; no Mac has a touch screen.
    if (/Macintosh/.test(agent)) return navigator.maxTouchPoints > 1 ? null : 'mac';
    if (/Windows NT/.test(agent)) return 'windows';
    if (/Linux/.test(agent)) return 'linux';
    return null;
  }

  function suggest() {
    var found = system();
    var card = found && document.querySelector('[data-system="' + found + '"]');
    if (!card) return;
    // Moved in the page itself, so the keyboard meets the cards in the order they are seen.
    card.parentNode.prepend(card);
    card.querySelector('.suggested').hidden = false;
    var button = document.querySelector('[data-download]');
    if (button) button.textContent = 'Download for ' + NAMES[found];
  }

  window.acpDownload = { system: system };
  suggest();
})();
