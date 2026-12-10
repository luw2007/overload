/**
 * preact-lite — Lightweight zero-build local ESM Virtual DOM runtime (Preact-compatible API).
 * Provides `h`, `Fragment`, `rawHtml`, `render` (real DOM diffing), and `renderToString` (SSR/test).
 * Zero external dependencies, zero CDN, preserves form inputs, scroll position, and text selection.
 */

export const Fragment = Symbol.for("preact-lite.Fragment");
const RAW_HTML = Symbol.for("preact-lite.RawHtml");

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
});

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const BOOL_ATTRS = new Set([
  "disabled", "checked", "selected", "open", "hidden", "readonly",
  "required", "autofocus", "multiple", "novalidate",
]);

/** Strictly escapes text for safe interpolation into HTML content or attributes. */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/** Wraps an already-sanitized HTML string as a VNode (for legacy string-content interop). */
export function rawHtml(html) {
  return { type: RAW_HTML, props: { html: String(html ?? "") }, key: null };
}

function flattenChildren(input, out = []) {
  for (let i = 0; i < input.length; i += 1) {
    const child = input[i];
    if (child === null || child === undefined || typeof child === "boolean") continue;
    if (Array.isArray(child)) {
      flattenChildren(child, out);
    } else if (typeof child === "object" && child.type !== undefined) {
      out.push(child);
    } else {
      out.push(String(child));
    }
  }
  return out;
}

/** Creates a virtual DOM node. */
export function h(type, props, ...children) {
  const normalizedProps = props ? { ...props } : {};
  const key = normalizedProps.key !== undefined && normalizedProps.key !== null ? String(normalizedProps.key) : null;
  if ("key" in normalizedProps) delete normalizedProps.key;
  const flatChildren = flattenChildren(children);
  if (flatChildren.length > 0) {
    normalizedProps.children = flatChildren;
  } else if (normalizedProps.children !== undefined) {
    normalizedProps.children = flattenChildren(
      Array.isArray(normalizedProps.children) ? normalizedProps.children : [normalizedProps.children],
    );
  } else {
    normalizedProps.children = [];
  }
  return { type, props: normalizedProps, key };
}

/** Detects whether a target container is a live browser DOM Element (vs a headless test stub). */
export function isRealDomElement(el) {
  return Boolean(
    typeof document !== "undefined"
    && el
    && el.nodeType === 1
    && typeof document.createElement === "function"
    && typeof el.appendChild === "function",
  );
}

function resolveVNode(vnode) {
  let current = vnode;
  let guard = 0;
  while (current && typeof current === "object" && typeof current.type === "function" && guard < 32) {
    current = current.type(current.props || {});
    guard += 1;
  }
  return current;
}

function styleObjectToString(styleObj) {
  return Object.entries(styleObj)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${String(v)}`)
    .join(";");
}

function applyProp(dom, name, value, prevValue) {
  if (name === "children" || name === "key" || name === "ref") return;
  if (name.startsWith("on") && typeof value === "function") {
    const eventName = name.slice(2).toLowerCase();
    if (prevValue && prevValue !== value) dom.removeEventListener(eventName, prevValue);
    if (prevValue !== value) dom.addEventListener(eventName, value);
    return;
  }
  if (name.startsWith("on") && !value && typeof prevValue === "function") {
    dom.removeEventListener(name.slice(2).toLowerCase(), prevValue);
    return;
  }
  const attrName = name === "className" ? "class" : name;
  if (attrName === "style") {
    const nextCss = typeof value === "object" && value !== null ? styleObjectToString(value) : String(value ?? "");
    const prevCss = typeof prevValue === "object" && prevValue !== null ? styleObjectToString(prevValue) : String(prevValue ?? "");
    if (nextCss !== prevCss) {
      if (nextCss) dom.setAttribute("style", nextCss);
      else dom.removeAttribute("style");
    }
    return;
  }
  if (attrName === "value" && (dom.tagName === "INPUT" || dom.tagName === "TEXTAREA" || dom.tagName === "SELECT")) {
    const strVal = value === null || value === undefined ? "" : String(value);
    if (dom.value !== strVal && dom !== document.activeElement) {
      dom.value = strVal;
    }
    if (dom.getAttribute("value") !== strVal && dom.tagName === "INPUT" && dom.type === "hidden") {
      dom.setAttribute("value", strVal);
    }
    return;
  }
  if (BOOL_ATTRS.has(attrName)) {
    const boolVal = Boolean(value);
    if (attrName in dom) dom[attrName] = boolVal;
    if (boolVal) dom.setAttribute(attrName, "");
    else dom.removeAttribute(attrName);
    return;
  }
  if (value === null || value === undefined || value === false) {
    dom.removeAttribute(attrName);
  } else if (value !== prevValue) {
    dom.setAttribute(attrName, value === true ? "" : String(value));
  }
}

function updateProps(dom, nextProps, prevProps) {
  for (const key in prevProps) {
    if (!(key in nextProps)) {
      applyProp(dom, key, null, prevProps[key]);
    }
  }
  for (const key in nextProps) {
    if (nextProps[key] !== prevProps[key] || key === "value" || BOOL_ATTRS.has(key)) {
      applyProp(dom, key, nextProps[key], prevProps[key]);
    }
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createDomNode(vnode, isSvg = false) {
  const resolved = resolveVNode(vnode);
  if (resolved === null || resolved === undefined || typeof resolved === "boolean") {
    return document.createTextNode("");
  }
  if (typeof resolved === "string" || typeof resolved === "number") {
    return document.createTextNode(String(resolved));
  }
  if (resolved.type === RAW_HTML) {
    const span = document.createElement("div");
    span.setAttribute("data-vdom-raw", "true");
    span.innerHTML = resolved.props.html;
    span._vnode = resolved;
    return span;
  }
  if (resolved.type === Fragment) {
    const frag = document.createDocumentFragment();
    for (const child of resolved.props.children || []) {
      frag.appendChild(createDomNode(child, isSvg));
    }
    return frag;
  }
  const elIsSvg = resolved.type === "svg" ? true : isSvg;
  const el = elIsSvg && typeof document.createElementNS === "function"
    ? document.createElementNS(SVG_NS, resolved.type)
    : document.createElement(resolved.type);
  updateProps(el, resolved.props, {});
  const childIsSvg = resolved.type === "foreignObject" ? false : elIsSvg;
  for (const child of resolved.props.children || []) {
    el.appendChild(createDomNode(child, childIsSvg));
  }
  el._vnode = resolved;
  return el;
}

function isSameVNode(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === "string" || typeof a === "number") return true;
  if (!a || !b) return false;
  return a.type === b.type && a.key === b.key;
}

function patchNode(parent, dom, nextVNode, prevVNode, isSvg = false) {
  const next = resolveVNode(nextVNode);
  const prev = resolveVNode(prevVNode);

  if (next === null || next === undefined || typeof next === "boolean") {
    if (dom && dom.parentNode === parent) parent.removeChild(dom);
    return null;
  }

  if (!dom) {
    const created = createDomNode(next, isSvg);
    parent.appendChild(created);
    return created;
  }

  if (typeof next === "string" || typeof next === "number") {
    const str = String(next);
    if (dom.nodeType === 3) {
      if (dom.nodeValue !== str) dom.nodeValue = str;
      return dom;
    }
    const textNode = document.createTextNode(str);
    parent.replaceChild(textNode, dom);
    return textNode;
  }

  if (next.type === RAW_HTML) {
    if (prev && prev.type === RAW_HTML && dom.nodeType === 1 && dom.getAttribute("data-vdom-raw") === "true") {
      if (prev.props.html !== next.props.html) {
        dom.innerHTML = next.props.html;
      }
      dom._vnode = next;
      return dom;
    }
    const created = createDomNode(next, isSvg);
    parent.replaceChild(created, dom);
    return created;
  }

  if (!prev || typeof prev !== "object" || prev.type !== next.type || prev.key !== next.key || dom.nodeType !== 1) {
    const created = createDomNode(next, isSvg);
    parent.replaceChild(created, dom);
    return created;
  }

  const nextIsSvg = next.type === "svg" ? true : (next.type === "foreignObject" ? false : isSvg);
  updateProps(dom, next.props, prev.props || {});
  patchChildren(dom, next.props.children || [], prev.props?.children || [], nextIsSvg);
  dom._vnode = next;
  return dom;
}

function patchChildren(parent, nextChildren, prevChildren, isSvg = false) {
  const hasKeys = nextChildren.some((c) => c && typeof c === "object" && c.key !== null);

  if (!hasKeys) {
    const maxLen = Math.max(nextChildren.length, prevChildren.length);
    for (let i = 0; i < maxLen; i += 1) {
      const nextChild = nextChildren[i];
      const prevChild = prevChildren[i];
      const existingDom = parent.childNodes[i] || null;
      if (i >= nextChildren.length) {
        if (existingDom) parent.removeChild(existingDom);
      } else if (!existingDom) {
        parent.appendChild(createDomNode(nextChild, isSvg));
      } else {
        patchNode(parent, existingDom, nextChild, prevChild, isSvg);
      }
    }
    while (parent.childNodes.length > nextChildren.length) {
      parent.removeChild(parent.lastChild);
    }
    return;
  }

  // Keyed reconciliation
  const keyedOld = new Map();
  const unkeyedOld = [];
  const domNodes = Array.from(parent.childNodes);
  for (let i = 0; i < prevChildren.length; i += 1) {
    const prevChild = prevChildren[i];
    const domNode = domNodes[i];
    if (!domNode) continue;
    if (prevChild && typeof prevChild === "object" && prevChild.key !== null) {
      keyedOld.set(prevChild.key, { vnode: prevChild, dom: domNode });
    } else {
      unkeyedOld.push({ vnode: prevChild, dom: domNode });
    }
  }

  const nextDoms = [];
  let unkeyedIdx = 0;
  for (let i = 0; i < nextChildren.length; i += 1) {
    const nextChild = nextChildren[i];
    let match = null;
    if (nextChild && typeof nextChild === "object" && nextChild.key !== null) {
      match = keyedOld.get(nextChild.key) || null;
      if (match) keyedOld.delete(nextChild.key);
    } else if (unkeyedIdx < unkeyedOld.length) {
      match = unkeyedOld[unkeyedIdx++];
    }

    let patchedDom;
    if (match && isSameVNode(match.vnode, nextChild)) {
      patchedDom = patchNode(parent, match.dom, nextChild, match.vnode, isSvg);
    } else {
      patchedDom = createDomNode(nextChild, isSvg);
      if (match && match.dom.parentNode === parent) parent.replaceChild(patchedDom, match.dom);
    }
    if (patchedDom) nextDoms.push(patchedDom);
  }

  for (const leftover of keyedOld.values()) {
    if (leftover.dom.parentNode === parent) parent.removeChild(leftover.dom);
  }
  while (unkeyedIdx < unkeyedOld.length) {
    const leftover = unkeyedOld[unkeyedIdx++];
    if (leftover.dom.parentNode === parent) parent.removeChild(leftover.dom);
  }

  for (let i = 0; i < nextDoms.length; i += 1) {
    const desired = nextDoms[i];
    const currentAtPos = parent.childNodes[i];
    if (currentAtPos !== desired) {
      parent.insertBefore(desired, currentAtPos || null);
    }
  }
}

/**
 * Mounts or incrementally diffs `vnode` into a live DOM container without wiping unchanged nodes.
 */
export function render(vnode, container) {
  if (!isRealDomElement(container)) return;
  const prevVNode = container._vnode || null;
  const existingChild = prevVNode ? container.firstChild : null;

  if (!prevVNode) {
    container.textContent = "";
    const dom = createDomNode(vnode);
    container.appendChild(dom);
    container._vnode = vnode;
    return;
  }

  patchNode(container, existingChild, vnode, prevVNode);
  container._vnode = vnode;
}

/** Serializes a VNode tree into a strictly escaped HTML string (for headless tests & SSR). */
export function renderToString(vnode) {
  const resolved = resolveVNode(vnode);
  if (resolved === null || resolved === undefined || typeof resolved === "boolean") return "";
  if (typeof resolved === "string" || typeof resolved === "number") return escapeHtml(resolved);
  if (Array.isArray(resolved)) return resolved.map(renderToString).join("");
  if (resolved.type === RAW_HTML) return resolved.props.html;
  if (resolved.type === Fragment) {
    return (resolved.props.children || []).map(renderToString).join("");
  }

  const tag = String(resolved.type);
  const props = resolved.props || {};
  let attrs = "";
  for (const [key, rawVal] of Object.entries(props)) {
    if (key === "children" || key === "key" || key === "ref" || key.startsWith("on")) continue;
    if (rawVal === null || rawVal === undefined || rawVal === false) continue;
    const attrName = key === "className" ? "class" : key;
    if (attrName === "style" && typeof rawVal === "object") {
      const css = styleObjectToString(rawVal);
      if (css) attrs += ` style="${escapeHtml(css)}"`;
      continue;
    }
    if (BOOL_ATTRS.has(attrName)) {
      if (rawVal) attrs += ` ${attrName}`;
      continue;
    }
    if (rawVal === true) {
      attrs += ` ${attrName}`;
    } else {
      attrs += ` ${attrName}="${escapeHtml(rawVal)}"`;
    }
  }

  if (VOID_TAGS.has(tag)) {
    return `<${tag}${attrs} />`;
  }
  const inner = (props.children || []).map(renderToString).join("");
  return `<${tag}${attrs}>${inner}</${tag}>`;
}
