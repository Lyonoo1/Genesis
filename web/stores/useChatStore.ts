import { create } from "zustand";
import { createMessagesSlice } from "./chat/messagesSlice";
import { createStreamFrameSlice } from "./chat/streamFrameSlice";
import { createSteeringSlice } from "./chat/steeringSlice";
import { createComposerContextSlice } from "./chat/composerContextSlice";
import type { ChatState } from "./chat/types";

export type {
  BatchedChatFrame,
  SubagentToolCallSyncItem,
  QueuedSteeringItem,
  SessionStreamInfo,
  AttachedContextItem,
  ChatState,
} from "./chat/types";

export { normalizeSessionMessages } from "./chat/helpers";
export {
  clearSteeringDequeueTimer,
  clearAllSteeringDequeueTimers,
} from "./chat/steeringSlice";

export const useChatStore = create<ChatState>()((set, get) => ({
  ...createMessagesSlice(set, get),
  ...createStreamFrameSlice(set, get),
  ...createSteeringSlice(set, get),
  ...createComposerContextSlice(set, get),
}));
