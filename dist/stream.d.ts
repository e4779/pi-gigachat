import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@mariozechner/pi-ai";
export declare function streamSimpleGigaChat(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream;
