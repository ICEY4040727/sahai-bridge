import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ControlEvent, ControlPolicy, ControlTier } from "shared";
import useSWR from "swr";
import {
  getControlPolicy,
  getControlStreamUrl,
  parseControlEvent,
  takeBackControl,
  unlockControl,
  updateControlPolicy,
} from "../api/control";
import type { EventHandler } from "./useEventSource";
import { useEventSource } from "./useEventSource";

/** SWR key：单例策略，控制条 / 未来的审计面板共用。 */
const CONTROL_POLICY_KEY = "/control/policy";

/**
 * R3：控制条数据源 —— SWR 初始加载 + `/v1/control/stream` 实时同步。
 *
 * `control-policy-changed` 事件携带完整策略，直接写入 SWR 缓存，
 * 免去一次回程 GET；`control-action-blocked` 透传给调用方做 toast/审计。
 */
export function useControlPolicy(onBlocked?: (event: ControlEvent) => void) {
  const { data, mutate } = useSWR(CONTROL_POLICY_KEY, getControlPolicy, {
    // 控制条常驻顶栏，不用 suspense，避免阻塞首屏路由
    suspense: false,
  });

  const onBlockedRef = useRef(onBlocked);
  useEffect(() => {
    onBlockedRef.current = onBlocked;
  }, [onBlocked]);

  const handlePolicyChanged = useCallback(
    (data: string) => {
      const event = parseControlEvent(data);
      if (event?.type === "control-policy-changed") {
        // 服务端是唯一写方，直接写回缓存即可保持各视图一致
        mutate(event.policy, { revalidate: false });
      }
    },
    [mutate],
  );

  const handleActionBlocked = useCallback((data: string) => {
    const event = parseControlEvent(data);
    if (event) {
      onBlockedRef.current?.(event);
    }
  }, []);

  const eventHandlers: EventHandler[] = useMemo(
    () => [
      { event: "control-policy-changed", handler: handlePolicyChanged },
      { event: "control-action-blocked", handler: handleActionBlocked },
    ],
    [handlePolicyChanged, handleActionBlocked],
  );

  const { connected } = useEventSource(
    { url: getControlStreamUrl() },
    eventHandlers,
  );

  const setMaxTier = useCallback(
    async (maxTier: ControlTier) => {
      await updateControlPolicy({ maxTier });
      await mutate();
    },
    [mutate],
  );

  /** 一键收回：非 read 工具全部拒绝，档位/模式保留待恢复。 */
  const takeBack = useCallback(async () => {
    await takeBackControl();
    await mutate();
  }, [mutate]);

  /** 恢复控制：解除锁定，回到 take-back 之前的档位/模式。 */
  const unlock = useCallback(async () => {
    await unlockControl();
    await mutate();
  }, [mutate]);

  return {
    /** 未加载完成时为 undefined；控制条渲染默认态即可 */
    policy: data as ControlPolicy | undefined,
    connected,
    setMaxTier,
    takeBack,
    unlock,
    mutate,
  };
}
