// Fake `gpui-kit` and `gpui-base` for wiring.test.js. Elements are inert (render isn't under test);
// the textarea keeps its text and its handlers, so a test can type and press Cmd+Enter.
const el = () => new Proxy(function () {}, { get: () => () => el(), apply: () => el() });
export class View {}
export const div = el, svg = el, v_flex = el, h_flex = el;
export const Textarea = { new: el }, Scrollbar = { vertical: el };
export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
export const TextareaState = { new: () => {
  let value = ""; const handlers = {};
  return { set_auto_grow() {}, focus() {}, on(name, fn) { handlers[name] = fn; }, set_value(v) { value = v; }, value: () => value,
    emit(name, e, cx) { handlers[name]?.(e, cx); } };
} };

// herdr's rule for a `cx`: valid only during the call that handed it over. One handed to a
// `cx.spawn` or timer callback stays valid for that callback, awaits included. Using one after
// its call has returned throws, as herdr does; errors in spawned tasks are swallowed there, so
// here they are collected in `errors` for the test to check.
export function runtime() {
  const errors = [], timers = [];
  const make = (lasting) => {
    let live = true;
    const use = (what) => { if (!live) throw new Error(`cx is no longer valid (${what})`); };
    const cx = {
      notify() { use("notify"); }, stop_propagation() { use("stop_propagation"); },
      spawn(fn) { use("spawn"); Promise.resolve().then(() => fn(make(true).cx)).catch((e) => errors.push(e)); },
      focus_handle: () => ({ focus() {}, is_focused: () => false }), bind_keys() {},
      timer: { after(ms, fn) { use("timer.after"); timers.push({ ms, fn }); }, every() { use("timer.every"); } },
    };
    return { cx, end() { if (!lasting) live = false; } };
  };
  return {
    errors,
    // One call from herdr into the view (a click, a key, init): its cx dies when the call returns.
    call(fn) { const c = make(false); try { return fn(c.cx); } finally { c.end(); } },
    // Run the timers set so far (cx.timer.after), each with its own cx.
    runTimers() { for (const t of timers.splice(0)) t.fn(make(true).cx); },
  };
}
