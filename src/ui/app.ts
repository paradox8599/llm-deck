import { createCliRenderer, fg, StyledText, type CliRenderer, type KeyEvent } from "@opentui/core";
import { box, clipDisplay, text, type Screen, type View } from "./layout";
import { overview, type OverviewState } from "./views/overview";
import { history, type HistoryState } from "./views/history";
import { requests, type RequestsState } from "./views/requests";
import { system, type SystemState } from "./views/system";
import { requestModal } from "./components/modal";
import { header } from "./components/header";
import { palette as p } from "./theme";
import type { RequestRow } from "../types";
import type { PowerController, PowerKey } from "../power";

type Sources = Pick<Screen, "state" | "db" | "series" | "exportCsv"> & { power?: PowerController };
const hintDivider = "  │  ";
export async function startUI(sources: Sources, exit: (error?: unknown) => void) {
  const renderer = await createCliRenderer({ screenMode: "alternate-screen", exitOnCtrlC: false, exitSignals: [],
    backgroundColor: p.bg, consoleMode: "disabled", targetFps: 60, maxFps: 60, useMouse: true });
  return mountUI(renderer, sources, exit);
}

export async function mountUI(renderer: CliRenderer, sources: Sources, exit: (error?: unknown) => void) {
  let tab = 1, notice: { text: string; color: string; until: number } | undefined;
  let modal: ReturnType<typeof requestModal> | undefined, selected: RequestRow | undefined;
  const s: Screen = { ...sources, renderer, width: renderer.width, height: 0,
    detail(row) {
      selected = row;
      // Hide the entire sibling tree before mounting. A filled rectangle alone can
      // leave the second terminal cell of a wide glyph visible under the dialog.
      frame.visible = false;
      modal = requestModal(s, row);
      renderer.root.add(modal.root);
    },
    notice(msg, error) { notice = { text: msg, color: error ? p.error : p.amber, until: Date.now() + 6000 }; },
  };
  const frame = box(s, { width: "100%", height: "100%", backgroundColor: p.bg });
  renderer.root.add(frame);
  const head = header(s, tab, sources.power);
  frame.add(head.root);
  const body = box(s, { flexGrow: 1, minHeight: 0 });
  frame.add(body);
  const footer = text(s, frame, 1, p.amber);
  const home: OverviewState = { window: 1, selected: 0 };
  const past: HistoryState = {};
  const records: RequestsState = { period: 0, selected: 0, offset: 0 };
  const sys: SystemState = { offset: 0 };
  let view: View | undefined;
  function rebuild() {
    view?.destroy?.();
    view?.root.destroyRecursively();
    s.width = Math.max(renderer.width, 1);
    s.height = Math.max(1, renderer.height - head.update(tab) - 1);
    switch (tab) {
      case 1: view = overview(s, home); break;
      case 2: view = history(s, past); break;
      case 3: view = requests(s, records); break;
      default: view = system(s, sys);
    }
    body.add(view.root);
    if (selected) {
      const offset = modal?.scroll.scrollTop ?? 0;
      modal?.root.destroyRecursively();
      s.detail(selected);
      modal?.scroll.scrollTo(offset);
    }
  }
  function refresh() {
    if (modal || !view) return;
    head.update(tab);
    if (notice && Date.now() < notice.until) {
      footer.content = new StyledText([fg(notice.color)(clipDisplay(` ${notice.text}`, s.width))]);
    } else {
      notice = undefined;
      const powerHint = !sources.power ? "" : s.width < 80 ? "  1–4" : "  1–4 功耗档位";
      const global = s.width < 56 ? " Tab  q" : ` Tab 切页${powerHint}  q 退出`;
      const room = s.width - Bun.stringWidth(global + hintDivider);
      footer.content = room > 1 ? new StyledText([
        fg(p.muted)(global), fg(p.rule)(hintDivider), fg(p.amber)(clipDisplay(view.hints, room)),
      ]) : new StyledText([fg(p.amber)(clipDisplay(view.hints, s.width))]);
    }
    view.refresh();
  }
  const safeRefresh = () => { try { refresh(); } catch (error) { exit(error); } };
  function key(k: KeyEvent) {
    try {
      const name = k.sequence === "G" || (k.name === "g" && k.shift) ? "G" : k.name;
      if (name === "q" || (k.ctrl && name === "c")) { exit(); return; }
      if (modal) {
        switch (name) {
          case "up": case "k": modal.scroll.scrollBy(-1); return;
          case "down": case "j": modal.scroll.scrollBy(1); return;
          case "pageup": modal.scroll.scrollBy(-1, "viewport"); return;
          case "pagedown": modal.scroll.scrollBy(1, "viewport"); return;
          case "home": modal.scroll.scrollTo(0); return;
          case "end": modal.scroll.scrollTo(Infinity); return;
          case "escape": break;
          default: return;
        }
        modal.root.destroyRecursively(); modal = undefined; selected = undefined;
        frame.visible = true;
      } else if (name === "tab") {
        tab = (tab - 1 + (k.shift ? 3 : 1)) % 4 + 1;
        rebuild();
      } else if (/^f[1-4]$/.test(name)) {
        tab = Number(name.slice(1));
        rebuild();
      } else if (/^[1-4]$/.test(name)) {
        void sources.power?.select(Number(name) as PowerKey).then(safeRefresh, exit);
      }
      else view?.key(name);
      refresh();
    } catch (error) { exit(error); }
  }
  const resize = () => { try { rebuild(); refresh(); } catch (error) { exit(error); } };
  try { rebuild(); refresh(); }
  catch (error) { view?.destroy?.(); head.destroy(); renderer.destroy(); await renderer.closed; throw error; }
  renderer.keyInput.on("keypress", key);
  renderer.on("resize", resize);
  const timer = setInterval(safeRefresh, 500);
  return async () => {
    clearInterval(timer);
    renderer.keyInput.off("keypress", key);
    renderer.off("resize", resize);
    view?.destroy?.();
    head.destroy();
    view = undefined;
    renderer.destroy();
    await renderer.closed;
  };
}
