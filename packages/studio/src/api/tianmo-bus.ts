/**
 * 天魔事件总线 —— 采集落库（发布者）与消费频道（监听者）的解耦层。
 *
 * 照搬榜天下 hot-news/bus 的模式（node:events 原生 EventEmitter，零依赖）：
 * · 采集侧只 emit 事件——不认识任何频道、不等任何消费结果；
 * · 频道策略在消费者装配处 on() 注册，数据一到自动触发消费逻辑；
 * · 监听器 async 且不被 await（fire-and-forget）——采集节奏恒定，
 *   消费慢/挂了都不影响采集；每个监听器自吞异常，一个频道挂了不上抛。
 *
 * 演进路径：单机 EventEmitter → 多实例时升级 Redis pub/sub / Streams，
 * 发布点不动（榜天下 ranking:recompute 已有同样的取舍声明）。
 */
import { EventEmitter } from "node:events";

export interface HotboardCollectedEvent {
  /** 本轮落库的热点条目数 */
  readonly items: number;
  readonly collectedAt: number;
}

type Listener = (event: HotboardCollectedEvent) => void | Promise<void>;

const EVENT_HOTBOARD_COLLECTED = "hotboard:collected";

class TianmoBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }

  /**
   * 采集落库完成后调用：从库出发发布事件（数据第一归宿是 PG，
   * 事件只带计量信息，消费侧自己读库——消息不搬大 payload）。
   * 异步发布、自吞异常：发布失败不影响采集主流程。
   */
  publishHotboardCollected(event: HotboardCollectedEvent): void {
    void (async () => {
      console.log(`[tianmo-bus] 发布采集事件：${event.items} 条（${this.listenerCount(EVENT_HOTBOARD_COLLECTED)} 个消费者）`);
      this.emit(EVENT_HOTBOARD_COLLECTED, event);
    })().catch((err) => {
      console.error("[tianmo-bus] 发布采集事件失败（不影响采集）", err);
    });
  }

  /** 消费频道注册监听器（消费者装配处调用；监听器自吞异常）。 */
  onHotboardCollected(listener: Listener): void {
    this.on(EVENT_HOTBOARD_COLLECTED, (event: HotboardCollectedEvent) => {
      Promise.resolve(listener(event)).catch((err) => {
        console.error("[tianmo-bus] 频道消费异常（已隔离）", err);
      });
    });
  }
}

export const tianmoBus = new TianmoBus();
