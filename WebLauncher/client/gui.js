'use strict';
// Renders the place's own UI.
//
// Every GuiObject under a ScreenGui becomes a DOM element layered over the
// canvas. DOM is used rather than canvas drawing so text, fonts and wrapping
// come out right, and so buttons get real mouse events to feed back into
// MouseButton1Click.

(function (root, factory) {
  root.RT = Object.assign(root.RT || {}, factory(root.RT));
})(typeof self !== 'undefined' ? self : this, function (RT) {

const { isA, Color3 } = RT;

// Enum.Font -> a CSS stack. The engine's own faces are not available, so these
// are the nearest widely-present equivalents.
const FONTS = {
  0: '"Helvetica Neue", Helvetica, Arial, sans-serif',          // Legacy
  1: 'Arial, Helvetica, sans-serif',
  2: 'Arial, Helvetica, sans-serif',
  3: '"Source Sans Pro", "Segoe UI", system-ui, sans-serif',
  4: '"Source Sans Pro", "Segoe UI", system-ui, sans-serif',
  5: '"Source Sans Pro", "Segoe UI", system-ui, sans-serif',
  6: '"Source Sans Pro", "Segoe UI", system-ui, sans-serif',
  7: 'Bodoni, Didot, Georgia, serif',
  8: 'Garamond, Georgia, serif',
  9: '"Comic Sans MS", cursive',
  10: 'Consolas, "Courier New", monospace',
  11: '"Arial Narrow", Arial, sans-serif',
  12: '"Trebuchet MS", sans-serif',
  13: '"Courier New", monospace',
  14: 'Papyrus, fantasy',
  15: 'Garamond, serif',
  16: '"Source Sans Pro", "Segoe UI", system-ui, sans-serif',
};
const BOLD_FONTS = new Set([2, 4, 16]);
const XALIGN = { 0: 'flex-start', 1: 'flex-end', 2: 'center' };
const YALIGN = { 0: 'flex-start', 1: 'center', 2: 'flex-end' };

function enumVal(v, d) {
  if (v === undefined || v === null) return d;
  return v.Value !== undefined ? v.Value : v;
}
function cssColor(c, transparency) {
  if (!c) return 'transparent';
  const a = 1 - Math.max(0, Math.min(1, transparency || 0));
  const r = Math.round(c.r * 255), g = Math.round(c.g * 255), b = Math.round(c.b * 255);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
}

function createGuiRenderer(host, dm, opts = {}) {
  const layer = document.createElement('div');
  layer.className = 'rbx-guilayer';
  host.appendChild(layer);

  const nodes = new Map();     // Inst -> { el, conns }
  let roots = [];              // ScreenGui instances being shown

  function isGui(inst) { return isA(inst.ClassName, 'GuiObject'); }

  function makeElement(inst) {
    const el = document.createElement('div');
    el.className = 'rbx-gui';
    el.dataset.cls = inst.ClassName;

    if (isA(inst.ClassName, 'TextLabel') || isA(inst.ClassName, 'TextButton') ||
        isA(inst.ClassName, 'TextBox')) {
      const span = document.createElement('span');
      span.className = 'rbx-text';
      el.appendChild(span);
    }
    if (isA(inst.ClassName, 'ImageLabel') || isA(inst.ClassName, 'ImageButton')) {
      const img = document.createElement('div');
      img.className = 'rbx-image';
      el.appendChild(img);
    }

    // Buttons feed their events back into the datamodel.
    if (isA(inst.ClassName, 'GuiButton')) {
      el.style.pointerEvents = 'auto';
      el.style.cursor = 'pointer';
      el.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        inst.signal('MouseButton1Down').Fire(e.offsetX, e.offsetY);
      });
      el.addEventListener('mouseup', (e) => {
        e.stopPropagation();
        inst.signal('MouseButton1Up').Fire(e.offsetX, e.offsetY);
      });
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        inst.signal('MouseButton1Click').Fire();
        inst.signal('Activated').Fire();
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault(); e.stopPropagation();
        inst.signal('MouseButton2Click').Fire();
      });
      el.addEventListener('mouseenter', () => inst.signal('MouseEnter').Fire());
      el.addEventListener('mouseleave', () => inst.signal('MouseLeave').Fire());
    }
    return el;
  }

  function apply(inst, el) {
    const p = inst.props;
    const pos = p.Position, size = p.Size, anchor = p.AnchorPoint;

    el.style.left = (pos ? pos.X.Scale * 100 : 0) + '%';
    el.style.top = (pos ? pos.Y.Scale * 100 : 0) + '%';
    el.style.width = (size ? size.X.Scale * 100 : 0) + '%';
    el.style.height = (size ? size.Y.Scale * 100 : 0) + '%';
    // Offsets go through margins so they add to the scaled values.
    el.style.marginLeft = (pos ? pos.X.Offset : 0) + 'px';
    el.style.marginTop = (pos ? pos.Y.Offset : 0) + 'px';
    const ow = size ? size.X.Offset : 0, oh = size ? size.Y.Offset : 0;
    el.style.minWidth = el.style.maxWidth = '';
    el.style.boxSizing = 'border-box';
    if (ow) el.style.width = 'calc(' + (size.X.Scale * 100) + '% + ' + ow + 'px)';
    if (oh) el.style.height = 'calc(' + (size.Y.Scale * 100) + '% + ' + oh + 'px)';

    const ax = anchor ? anchor.x : 0, ay = anchor ? anchor.y : 0;
    const rot = p.Rotation || 0;
    const tr = [];
    if (ax || ay) tr.push('translate(' + (-ax * 100) + '%,' + (-ay * 100) + '%)');
    if (rot) tr.push('rotate(' + rot + 'deg)');
    el.style.transform = tr.join(' ');

    el.style.background = cssColor(p.BackgroundColor3, p.BackgroundTransparency);
    const bw = p.BorderSizePixel === undefined ? 1 : p.BorderSizePixel;
    el.style.border = bw > 0 ? bw + 'px solid ' + cssColor(p.BorderColor3, 0) : 'none';
    el.style.display = (p.Visible === false) ? 'none' : 'block';
    el.style.zIndex = String(p.ZIndex || 1);
    el.style.overflow = p.ClipsDescendants ? 'hidden' : 'visible';

    const span = el.querySelector(':scope > .rbx-text');
    if (span) {
      span.textContent = p.Text === undefined ? '' : String(p.Text);
      span.style.color = cssColor(p.TextColor3, p.TextTransparency);
      const f = enumVal(p.Font, 0);
      span.style.fontFamily = FONTS[f] || FONTS[0];
      span.style.fontWeight = BOLD_FONTS.has(f) ? '700' : '400';
      span.style.justifyContent = XALIGN[enumVal(p.TextXAlignment, 2)] || 'center';
      span.style.alignItems = YALIGN[enumVal(p.TextYAlignment, 1)] || 'center';
      span.style.whiteSpace = p.TextWrapped ? 'normal' : 'pre';
      if (p.TextScaled) {
        // Scaled text fills the box height; the engine fits width too, but
        // height alone is close and costs no measuring pass.
        span.style.fontSize = '';
        span.dataset.scaled = '1';
      } else {
        span.dataset.scaled = '';
        span.style.fontSize = (p.TextSize || 14) + 'px';
      }
      span.style.textShadow = (p.TextStrokeTransparency !== undefined && p.TextStrokeTransparency < 1)
        ? '0 0 2px ' + cssColor(p.TextStrokeColor3, p.TextStrokeTransparency) : '';
    }

    const img = el.querySelector(':scope > .rbx-image');
    if (img) {
      const id = p.Image || '';
      // Asset ids cannot be fetched with no web service behind this, so the
      // slot is tinted rather than left blank.
      img.style.background = id ? cssColor(p.ImageColor3 || new Color3(0.8, 0.8, 0.8),
                                           0.35 + (p.ImageTransparency || 0) * 0.5) : 'transparent';
      img.title = id ? 'image ' + id + ' (not available offline)' : '';
    }
  }

  function mount(inst, parentEl) {
    if (!isGui(inst)) return;
    const el = makeElement(inst);
    apply(inst, el);
    parentEl.appendChild(el);

    const conns = [];
    conns.push(inst.Changed.Connect(() => apply(inst, el)));
    conns.push(inst.ChildAdded.Connect((c) => mount(c, el)));
    conns.push(inst.ChildRemoved.Connect((c) => unmount(c)));
    nodes.set(inst, { el, conns });

    for (const c of inst.children) mount(c, el);
  }

  function unmount(inst) {
    const n = nodes.get(inst);
    if (n) {
      for (const c of n.conns) c.Disconnect();
      if (n.el.parentNode) n.el.parentNode.removeChild(n.el);
      nodes.delete(inst);
    }
    for (const c of inst.children) unmount(c);
  }

  // Shows one ScreenGui: its children become top-level elements.
  function addScreenGui(sg) {
    if (roots.includes(sg)) return;
    roots.push(sg);
    const box = document.createElement('div');
    box.className = 'rbx-screengui';
    box.style.display = sg.props.Enabled === false ? 'none' : 'block';
    box.style.zIndex = String(sg.props.DisplayOrder || 0);
    layer.appendChild(box);
    const conns = [
      sg.Changed.Connect(() => {
        box.style.display = sg.props.Enabled === false ? 'none' : 'block';
        box.style.zIndex = String(sg.props.DisplayOrder || 0);
      }),
      sg.ChildAdded.Connect((c) => mount(c, box)),
      sg.ChildRemoved.Connect((c) => unmount(c)),
    ];
    nodes.set(sg, { el: box, conns });
    for (const c of sg.children) mount(c, box);
  }

  function removeScreenGui(sg) {
    roots = roots.filter(r => r !== sg);
    unmount(sg);
  }

  // Watches a container (PlayerGui) for ScreenGuis coming and going.
  function watch(container) {
    for (const c of container.children) if (c.ClassName === 'ScreenGui' || c.ClassName === 'GuiMain') addScreenGui(c);
    container.ChildAdded.Connect((c) => {
      if (c.ClassName === 'ScreenGui' || c.ClassName === 'GuiMain') addScreenGui(c);
    });
    container.ChildRemoved.Connect((c) => removeScreenGui(c));
  }

  // TextScaled is fitted to the box in both directions, the way the engine
  // does it. A width-only check is not enough: when TextWrapped is on the text
  // reflows instead of overflowing, so the height has to be measured too.
  // Binary search finds the largest size that fits; measuring forces layout,
  // so a label is only remeasured when its box or text actually changed.
  function refreshScaledText() {
    for (const { el } of nodes.values()) {
      if (!el.querySelector) continue;
      const span = el.querySelector(':scope > .rbx-text');
      if (!span || !span.dataset.scaled) continue;
      const w = span.clientWidth, h = span.clientHeight;
      if (!w || !h) continue;
      const stamp = w + 'x' + h + '|' + span.textContent;
      if (span.dataset.fitStamp === stamp) continue;
      span.dataset.fitStamp = stamp;

      const fits = (fs) => {
        span.style.fontSize = fs + 'px';
        return span.scrollHeight <= h + 1 && span.scrollWidth <= w + 1;
      };
      let lo = 5, hi = Math.max(6, Math.floor(h));
      if (fits(hi)) { lo = hi; }
      else {
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (fits(mid)) lo = mid; else hi = mid - 1;
        }
      }
      span.style.fontSize = lo + 'px';
    }
  }

  return {
    layer, watch, addScreenGui, removeScreenGui, refreshScaledText,
    get count() { return nodes.size; },
    dispose() {
      for (const n of nodes.values()) for (const c of n.conns) c.Disconnect();
      nodes.clear();
      if (layer.parentNode) layer.parentNode.removeChild(layer);
    },
  };
}

return { createGuiRenderer, FONTS };
});
