/**
 * 弹框控制器：拼进 WEB_UI 的同一个 IIFE，用原生 dialog 做模态。
 * 关闭方式：X 按钮、点遮罩、Esc（dialog 的 cancel 事件与 window keydown 兜底）。
 * 打开时锁页面滚动、记录来源焦点；关闭后恢复焦点、执行清理回调。
 * 刻意不用模板字符串：它本身是模板字符串的内容。
 */
export const MODAL_FACTORY = `
  function createModal(doc, win, parts) {
    var dialog = parts.dialog;
    var titleEl = parts.title;
    var bodyEl = parts.body;
    var closeBtn = parts.close;
    var dynamic = parts.dynamic === true;
    var restoreFocus = null;
    var cleanup = null;
    var FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

    function focusables() {
      var nodes = bodyEl.querySelectorAll ? bodyEl.querySelectorAll(FOCUSABLE) : [];
      var list = [];
      for (var i = 0; i < nodes.length; i++) {
        if (!nodes[i].disabled && nodes[i].hidden !== true) list.push(nodes[i]);
      }
      return list;
    }
    function close() {
      if (dialog.open) dialog.close();
    }
    function trapFocus(event) {
      var list = focusables();
      if (!list.length) { event.preventDefault(); return; }
      var first = list[0];
      var last = list[list.length - 1];
      var active = doc.activeElement;
      if (event.shiftKey && (active === first || active === closeBtn || !active)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    function onKeydown(event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key === 'Tab') trapFocus(event);
    }
    dialog.addEventListener('cancel', function (event) {
      if (event.cancelable) event.preventDefault();
      close();
    });
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog) close();
    });
    dialog.addEventListener('close', function () {
      doc.body.classList.remove('modal-open');
      var fn = cleanup;
      cleanup = null;
      if (fn) fn();
      if (restoreFocus && restoreFocus.focus) restoreFocus.focus();
      restoreFocus = null;
    });
    closeBtn.addEventListener('click', close);
    win.addEventListener('keydown', onKeydown);

    return {
      open: function (options) {
        options = options || {};
        if (dialog.open) dialog.close();
        restoreFocus = doc.activeElement;
        if (options.title !== undefined) titleEl.textContent = options.title;
        if (dynamic) {
          bodyEl.textContent = '';
          if (options.render) options.render(bodyEl);
        }
        cleanup = options.onClose || null;
        doc.body.classList.add('modal-open');
        if (dialog.showModal) dialog.showModal(); else dialog.open = true;
        var list = focusables();
        if (list.length) list[0].focus(); else if (closeBtn.focus) closeBtn.focus();
      },
      close: close,
      isOpen: function () { return dialog.open === true; }
    };
  }
`;
