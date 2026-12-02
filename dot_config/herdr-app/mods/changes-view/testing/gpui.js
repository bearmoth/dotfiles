// Fake `gpui-kit` and `gpui-base` for wiring.test.js. Elements are inert (render isn't under test);
// the textarea keeps its text and its handlers, so a test can type and press Cmd+Enter.
const el = () => new Proxy(function () {}, { get: () => () => el(), apply: () => el() });
export class View {}
export const div = el, svg = el, v_flex = el, h_flex = el;
export const Textarea = { new: el }, Scrollbar = { vertical: el };
export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
// The viewer's: a virtual list and its scroll handle, an editor for whole files.
export const v_virtual_list = el, Editor = { new: el }, EditorState = { new: () => ({ release() {}, focus() {} }) };
export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, viewport_size: () => ({ width: 800, height: 600 }), offset: () => ({ x: 0, y: 0 }) }) };
export const TextareaState = { new: () => {
  let value = ""; const handlers = {};
  // sets: how often the view replaced the text (set_value), which in the app may move the caret.
  return { sets: 0, set_auto_grow() {}, focus() {}, on(name, fn) { handlers[name] = fn; }, set_value(v) { value = v; this.sets++; }, value: () => value,
    emit(name, e, cx) { handlers[name]?.(e, cx); } };
} };

// herdr's rule for a `cx`: valid only during the call that handed it over. One handed to a
// `cx.spawn` callback is valid for that task, awaits included. Using one after its call has
// returned throws, as herdr does. Here a spawned task's cx also dies when the task ends: whether
// herdr's does isn't known, and the stricter rule catches a task borrowing another's cx. Errors
// in spawned tasks are swallowed by herdr, so here they are collected in `errors` for the test
// to check. Timers (cx.timer.after / every) are accepted and never run.
export function runtime() {
  const errors = [], misuse = [];
  const make = () => {
    let live = true;
    // misuse keeps every use of a dead cx, even one whose throw the mod then catches.
    const use = (what) => { if (!live) { misuse.push(what); throw new Error(`cx is no longer valid (${what})`); } };
    const cx = {
      notify() { use("notify"); }, stop_propagation() { use("stop_propagation"); },
      spawn(fn) {
        use("spawn"); const task = make();
        Promise.resolve().then(async () => { try { await fn(task.cx); } catch (e) { errors.push(e); } finally { task.end(); } });
      },
      focus_handle: () => ({ focus() {}, is_focused: () => false }), bind_keys() {},
      timer: { after() { use("timer.after"); }, every() { use("timer.every"); } },
    };
    return { cx, end() { live = false; } };
  };
  return {
    errors, misuse,
    // One call from herdr into the view (a click, a key, init): its cx dies when the call returns.
    call(fn) { const c = make(); try { return fn(c.cx); } finally { c.end(); } },
  };
}
