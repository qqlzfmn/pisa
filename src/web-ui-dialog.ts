/**
 * 页面弹框：样式与宿主脚本，拼进控制台单页。
 * 弹框是页内分层，不跳转；三种关闭方式（X、遮罩、Esc）与焦点管理、滚动锁定都在这里。
 * 脚本刻意不用模板字符串：它本身是模板字符串的内容，反引号与 ${ 会打断拼接。
 */
export const DIALOG_CSS = `
  .modal-backdrop { position: fixed; inset: 0; z-index: 10; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0, 0, 0, .45); }
  .modal-backdrop[hidden] { display: none; }
  .modal { display: flex; flex-direction: column; width: min(1000px, 100%); max-height: min(88vh, 960px); background: var(--bg); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 16px 48px rgba(0, 0, 0, .35); }
  .modal.large { width: min(1240px, 100%); }
  .modal-header { display: flex; align-items: center; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  .modal-header h2 { margin: 0; }
  .modal-close { border: 0; padding: 0 4px; font-size: 16px; line-height: 1; }
  .modal-body { padding: 16px; overflow: auto; display: grid; gap: 16px; align-content: start; }
  .modal-body section { border: 0; padding: 0; }
  .modal-body section > h2:first-child { margin-top: 0; }
  @media (max-width: 720px) {
    .modal-backdrop { padding: 0; }
    .modal, .modal.large { width: 100%; height: 100%; max-height: none; border: 0; border-radius: 0; }
    .modal-body { padding: 12px; }
  }
`;

export const DIALOG_SCRIPT = `
  function createDialogs(doc) {
    var stack = [];
    var hooks = new Map();
    var lastFocus = null;
    var FOCUSABLE = 'button, [href], input, select, textarea';
    function focusables(root) {
      var all = root.querySelectorAll(FOCUSABLE);
      var list = [];
      for (var i = 0; i < all.length; i += 1) {
        var node = all[i];
        if (node.disabled || node.type === 'hidden') continue;
        list.push(node);
      }
      return list;
    }
    function panelOf(backdrop) { return backdrop.querySelector('.modal'); }
    function focusFirst(backdrop) {
      var panel = panelOf(backdrop);
      var list = panel ? focusables(panel) : [];
      var target = list.length ? list[0] : backdrop;
      if (target && target.focus) target.focus();
    }
    function run(backdrop) {
      var hook = hooks.get(backdrop);
      hooks.delete(backdrop);
      if (hook) hook();
    }
    function open(backdrop, onClose) {
      if (!backdrop) return;
      hooks.set(backdrop, typeof onClose === 'function' ? onClose : null);
      if (stack.indexOf(backdrop) !== -1) return;
      if (!stack.length) {
        lastFocus = doc.activeElement;
        doc.body.style.overflow = 'hidden';
      }
      backdrop.hidden = false;
      stack.push(backdrop);
      focusFirst(backdrop);
    }
    function close(backdrop) {
      var at = stack.indexOf(backdrop);
      if (at === -1) return;
      stack.splice(at, 1);
      backdrop.hidden = true;
      run(backdrop);
      if (!stack.length) {
        doc.body.style.overflow = '';
        var back = lastFocus;
        lastFocus = null;
        if (back && back.focus) back.focus();
        return;
      }
      focusFirst(stack[stack.length - 1]);
    }
    function closeTop() {
      if (stack.length) close(stack[stack.length - 1]);
    }
    function attach(backdrop) {
      if (!backdrop) return;
      var startedOnBackdrop = false;
      backdrop.addEventListener('mousedown', function (event) {
        startedOnBackdrop = event.target === backdrop;
      });
      backdrop.addEventListener('mouseup', function (event) {
        var outside = event.target === backdrop && startedOnBackdrop;
        startedOnBackdrop = false;
        if (outside) close(backdrop);
      });
      var panel = panelOf(backdrop);
      var closers = panel ? panel.querySelectorAll('[data-close]') : [];
      for (var i = 0; i < closers.length; i += 1) {
        (function (node) {
          node.addEventListener('click', function () { close(backdrop); });
        })(closers[i]);
      }
    }
    doc.addEventListener('keydown', function (event) {
      if (!stack.length) return;
      var top = stack[stack.length - 1];
      if (event.key === 'Escape') {
        if (event.preventDefault) event.preventDefault();
        closeTop();
        return;
      }
      if (event.key !== 'Tab') return;
      var panel = panelOf(top);
      var list = panel ? focusables(panel) : [];
      if (!list.length) return;
      var first = list[0];
      var last = list[list.length - 1];
      var active = doc.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        if (event.preventDefault) event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        if (event.preventDefault) event.preventDefault();
        first.focus();
      }
    });
    return {
      open: open,
      close: close,
      closeTop: closeTop,
      attach: attach,
      isOpen: function (backdrop) { return stack.indexOf(backdrop) !== -1; },
      depth: function () { return stack.length; }
    };
  }
`;
