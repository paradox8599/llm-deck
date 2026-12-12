import { parseThrottleMask, THROTTLE_LIMIT_MASK } from "../collectors/gpu";
import type { PowerController } from "../power";
import type { Snapshot } from "../types";

/** Keep transitions separate from the noisy request/worker log tail. */
export function monitorEvents(state: Snapshot) {
  const events: string[] = [];
  state.events = events;
  const previous = new Map<string, string>();
  function add(message: string) {
    events.unshift(`${new Date().toTimeString().slice(0, 8)}  ${message}`);
    if (events.length > 24) events.pop();
  }
  function changed(label: string, value?: string) {
    if (!value || previous.get(label) === value) return;
    previous.set(label, value);
    add(`${label}  ${value}`);
  }
  return { add, sample(power?: PowerController) {
    const { engine, gpu } = state;
    changed("服务", state.service);
    changed("隧道", state.tunnel);
    changed("API", engine.online ? "已连接" : "离线");
    if (engine.online) changed("模型", engine.model ?? "无活跃模型");
    if (power) {
      const { active, failure } = power.status;
      if (failure) changed("档位", `切换失败 · ${failure.message}`);
      else if (active && (active !== 1 || previous.has("档位"))) changed("档位", power.presets[active].name);
    }
    const mask = parseThrottleMask(gpu.throttleMask);
    if (mask != null && (mask & THROTTLE_LIMIT_MASK || previous.has("GPU"))) {
      changed("GPU", mask & THROTTLE_LIMIT_MASK ? `限频 ${gpu.throttleMask}` : "限频解除");
    }
  } };
}
