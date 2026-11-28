(function () {
  function isField(t) {
    return t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]');
  }
  document.addEventListener('contextmenu', function (e) {
    if (!isField(e.target)) e.preventDefault();
  });
  document.addEventListener('keydown', function (e) {
    var ctrl = e.ctrlKey || e.metaKey;
    var c = e.code;
    var blocked =
      c === 'F12' ||
      (ctrl && e.shiftKey && (c === 'KeyI' || c === 'KeyJ' || c === 'KeyC' || c === 'KeyK')) ||
      (ctrl && c === 'KeyU') ||
      (e.metaKey && e.altKey && (c === 'KeyI' || c === 'KeyJ' || c === 'KeyU' || c === 'KeyC'));
    if (blocked) { e.preventDefault(); e.stopPropagation(); }
  }, true);
})();
