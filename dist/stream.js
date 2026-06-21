import { calculateCost, createAssistantMessageEventStream, } from "@mariozechner/pi-ai";
import { GIGACHAT_DEFAULT_BASE_URL } from "./models.js";
import { GIGACHAT_DEFAULT_SCOPE, isAccessToken, normalizeScope, PiGigaChatClient, } from "./shared.js";
import { transformMessages } from "./transform-messages.js";
const GIGACHAT_DEFAULT_MODEL = "GigaChat";
export function streamSimpleGigaChat(model, context, options) {
    return streamGigaChat(model, context, options);
}
function streamGigaChat(model, context, options) {
    const stream = createAssistantMessageEventStream();
    (async () => {
        const output = createOutput(model);
        try {
            const auth = resolveAuth(options);
            const client = createClient(model, auth, options);
            let payload = buildChatPayload(model, context, options);
            const nextPayload = await options?.onPayload?.(payload, model);
            if (nextPayload !== undefined) {
                payload = nextPayload;
            }
            stream.push({ type: "start", partial: output });
            for await (const chunk of client.streamRobust(payload, options?.signal)) {
                consumeChunk(output, stream, chunk, model);
            }
            if (options?.signal?.aborted) {
                throw new Error("Request was aborted");
            }
            if (output.stopReason === "aborted" || output.stopReason === "error") {
                throw new Error("An unknown error occurred");
            }
            stream.push({ type: "done", reason: output.stopReason, message: output });
            stream.end();
        }
        catch (error) {
            output.stopReason = options?.signal?.aborted ? "aborted" : "error";
            output.errorMessage = await getErrorMessage(error);
            stream.push({ type: "error", reason: output.stopReason, error: output });
            stream.end();
        }
    })();
    return stream;
}
function createOutput(model) {
    return {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
    };
}
function resolveAuth(options) {
    const explicitScope = normalizeScope(options?.scope ?? process.env.GIGACHAT_SCOPE ?? "", GIGACHAT_DEFAULT_SCOPE);
    // Explicit env vars take priority over stored OAuth credentials.
    const envAccessToken = process.env.GIGACHAT_ACCESS_TOKEN;
    if (envAccessToken) {
        if (isAccessToken(envAccessToken)) {
            return { kind: "accessToken", accessToken: envAccessToken };
        }
        return {
            kind: "credentials",
            credentials: envAccessToken,
            scope: explicitScope,
        };
    }
    const envCredentials = process.env.GIGACHAT_CREDENTIALS;
    if (envCredentials) {
        return {
            kind: "credentials",
            credentials: envCredentials,
            scope: explicitScope,
        };
    }
    // Fall back to stored OAuth credentials (via pi's provider apiKey mechanism).
    const optionApiKey = resolveOptionApiKey(options?.apiKey);
    if (optionApiKey) {
        if (isAccessToken(optionApiKey)) {
            return { kind: "accessToken", accessToken: optionApiKey };
        }
        return {
            kind: "credentials",
            credentials: optionApiKey,
            scope: explicitScope,
        };
    }
    const user = options?.user ?? process.env.GIGACHAT_USER;
    const password = options?.password ?? process.env.GIGACHAT_PASSWORD;
    if (user && password) {
        return { kind: "password", user, password };
    }
    throw new Error("No GigaChat authentication configured. Run /login gigachat or set GIGACHAT_CREDENTIALS, GIGACHAT_ACCESS_TOKEN, or GIGACHAT_USER/GIGACHAT_PASSWORD.");
}
function resolveOptionApiKey(value) {
    // pi-ai passes the provider's apiKey setting through as a literal env var
    // name when the variable is unset. Do not treat that placeholder as a real
    // credential, otherwise GIGACHAT_USER/GIGACHAT_PASSWORD fallback is skipped.
    if (value === "GIGACHAT_CREDENTIALS") {
        return process.env.GIGACHAT_CREDENTIALS;
    }
    return value;
}
function createClient(model, auth, options) {
    const config = {
        model: model.id || GIGACHAT_DEFAULT_MODEL,
        baseUrl: options?.baseUrl ||
            process.env.GIGACHAT_BASE_URL ||
            model.baseUrl ||
            GIGACHAT_DEFAULT_BASE_URL,
        profanityCheck: options?.profanityCheck,
        dangerouslyAllowBrowser: isBrowserRuntime(),
    };
    switch (auth.kind) {
        case "accessToken":
            config.accessToken = auth.accessToken;
            break;
        case "credentials":
            config.credentials = auth.credentials;
            config.scope = auth.scope;
            break;
        case "password":
            config.user = auth.user;
            config.password = auth.password;
            break;
    }
    return new PiGigaChatClient(config);
}
function buildChatPayload(model, context, options) {
    const payload = {
        model: model.id,
        messages: convertMessages(model, context),
        stream: true,
    };
    if (options?.temperature !== undefined)
        payload.temperature = options.temperature;
    if (options?.maxTokens !== undefined)
        payload.max_tokens = options.maxTokens;
    if (options?.profanityCheck !== undefined)
        payload.profanity_check = options.profanityCheck;
    if (options?.repetitionPenalty !== undefined)
        payload.repetition_penalty = options.repetitionPenalty;
    if (options?.updateInterval !== undefined)
        payload.update_interval = options.updateInterval;
    if (context.tools?.length) {
        payload.functions = convertFunctions(context.tools);
        payload.function_call = options?.functionCall ?? "auto";
    }
    else if (options?.functionCall) {
        payload.function_call = options.functionCall;
    }
    return payload;
}
function consumeChunk(output, stream, chunk, model) {
    const chunkUsage = asRecord(asRecord(chunk)?.usage);
    if (chunkUsage) {
        output.usage = parseUsage(chunkUsage, model);
    }
    const choice = chunk.choices[0];
    if (!choice) {
        return;
    }
    if (choice.finish_reason) {
        output.stopReason = mapStopReason(choice.finish_reason);
    }
    const delta = choice.delta;
    if (delta.content) {
        let block = getCurrentTextBlock(output);
        if (!block) {
            block = { type: "text", text: "" };
            output.content.push(block);
            stream.push({
                type: "text_start",
                contentIndex: output.content.length - 1,
                partial: output,
            });
        }
        const textDelta = sanitizeSurrogates(delta.content);
        block.text += textDelta;
        stream.push({
            type: "text_delta",
            contentIndex: output.content.length - 1,
            delta: textDelta,
            partial: output,
        });
    }
    if (delta.function_call) {
        const currentText = getCurrentTextBlock(output);
        if (currentText) {
            stream.push({
                type: "text_end",
                contentIndex: output.content.length - 1,
                content: currentText.text,
                partial: output,
            });
        }
        let block = getCurrentToolCallBlock(output);
        if (!block) {
            block = {
                type: "toolCall",
                id: `gigachat_${output.content.filter((item) => item.type === "toolCall").length}`,
                name: "",
                arguments: {},
                partialArgs: "",
            };
            output.content.push(block);
            stream.push({
                type: "toolcall_start",
                contentIndex: output.content.length - 1,
                partial: output,
            });
        }
        if (delta.function_call.name) {
            block.name = delta.function_call.name;
        }
        const deltaArguments = normalizeToolArguments(asRecord(delta.function_call.arguments), block.name);
        if (deltaArguments) {
            block.arguments = mergeArguments(block.arguments, deltaArguments);
            block.partialArgs = JSON.stringify(block.arguments);
        }
        stream.push({
            type: "toolcall_delta",
            contentIndex: output.content.length - 1,
            delta: JSON.stringify(delta.function_call.arguments ?? {}),
            partial: output,
        });
    }
    finalizeCurrentBlocks(output, stream, choice.finish_reason);
}
function finalizeCurrentBlocks(output, stream, finishReason) {
    if (!finishReason) {
        return;
    }
    const lastBlock = output.content[output.content.length - 1];
    if (!lastBlock) {
        return;
    }
    if (lastBlock.type === "text") {
        stream.push({
            type: "text_end",
            contentIndex: output.content.length - 1,
            content: lastBlock.text,
            partial: output,
        });
        return;
    }
    if (lastBlock.type === "toolCall") {
        const toolCall = { ...lastBlock };
        delete toolCall.partialArgs;
        output.content[output.content.length - 1] = toolCall;
        stream.push({
            type: "toolcall_end",
            contentIndex: output.content.length - 1,
            toolCall,
            partial: output,
        });
    }
}
function convertMessages(model, context) {
    const messages = [];
    const transformedMessages = transformMessages(context.messages, model);
    const toolNameById = new Map();
    if (context.systemPrompt) {
        messages.push({
            role: "system",
            content: sanitizeSurrogates(context.systemPrompt),
        });
    }
    for (const message of transformedMessages) {
        if (message.role === "user") {
            if (typeof message.content === "string") {
                messages.push({
                    role: "user",
                    content: sanitizeSurrogates(message.content),
                });
            }
            else {
                const text = message.content
                    .filter((item) => item.type === "text")
                    .map((item) => sanitizeSurrogates(item.text))
                    .join("\n");
                if (text.length > 0) {
                    messages.push({ role: "user", content: text });
                }
            }
            continue;
        }
        if (message.role === "assistant") {
            const text = message.content
                .filter((item) => item.type === "text")
                .map((item) => sanitizeSurrogates(item.text))
                .join("");
            const toolCalls = message.content.filter((item) => item.type === "toolCall");
            for (const toolCall of toolCalls) {
                toolNameById.set(toolCall.id, toolCall.name);
            }
            if (toolCalls.length > 0) {
                const firstToolCall = toolCalls[0];
                messages.push({
                    role: "assistant",
                    content: text.length > 0 ? text : undefined,
                    function_call: {
                        name: firstToolCall.name,
                        arguments: firstToolCall.arguments,
                    },
                });
            }
            else {
                messages.push({ role: "assistant", content: text });
            }
            continue;
        }
        const toolMessage = message;
        const text = toolMessage.content
            .filter((item) => item.type === "text")
            .map((item) => sanitizeSurrogates(item.text))
            .join("\n");
        messages.push({
            role: "function",
            name: toolMessage.toolName ||
                toolNameById.get(toolMessage.toolCallId) ||
                "function",
            content: JSON.stringify(text.length > 0 ? text : "(no content)"),
        });
    }
    return messages;
}
function convertFunctions(tools) {
    return tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: convertFunctionParameters(tool.parameters),
    }));
}
function convertFunctionParameters(schema) {
    const type = asOptionalString(schema.type);
    const properties = asRecord(schema.properties);
    const required = Array.isArray(schema.required)
        ? schema.required.filter((item) => typeof item === "string")
        : undefined;
    if (!type && !properties && !required) {
        return undefined;
    }
    return {
        type,
        properties: properties
            ? convertFunctionProperties(properties)
            : type === "object"
                ? {}
                : undefined,
        required,
    };
}
function convertFunctionProperties(properties) {
    const result = {};
    for (const [key, value] of Object.entries(properties)) {
        const property = asRecord(value);
        if (!property) {
            continue;
        }
        const items = asRecord(property.items);
        const nestedProperties = asRecord(property.properties);
        const enumValues = Array.isArray(property.enum)
            ? property.enum.filter((item) => typeof item === "string")
            : undefined;
        const propertyType = asOptionalString(property.type);
        result[key] = {
            type: propertyType,
            description: asOptionalString(property.description),
            items: items ? convertUnknownRecord(items) : undefined,
            enum: enumValues,
            properties: nestedProperties
                ? convertFunctionProperties(nestedProperties)
                : propertyType === "object"
                    ? {}
                    : undefined,
        };
    }
    return result;
}
function convertUnknownRecord(record) {
    const result = {};
    for (const [key, value] of Object.entries(record)) {
        if (Array.isArray(value)) {
            result[key] = value;
            continue;
        }
        if (value && typeof value === "object") {
            result[key] = convertUnknownRecord(value);
            continue;
        }
        result[key] = value;
    }
    return result;
}
function getCurrentTextBlock(output) {
    const lastBlock = output.content[output.content.length - 1];
    return lastBlock?.type === "text" ? lastBlock : undefined;
}
function getCurrentToolCallBlock(output) {
    const lastBlock = output.content[output.content.length - 1];
    return lastBlock?.type === "toolCall"
        ? lastBlock
        : undefined;
}
function mergeArguments(current, delta) {
    return { ...current, ...delta };
}
function normalizeToolArguments(value, toolName) {
    if (!value) {
        return undefined;
    }
    return normalizeEscapedToolStrings(value, undefined, toolName);
}
function normalizeEscapedToolStrings(value, key, toolName) {
    if (typeof value === "string") {
        let normalized = value.replace(/\\'/g, "'").replace(/\\"/g, '"');
        if (shouldDecodeEscapedWhitespace(key, toolName)) {
            normalized = normalized
                .replace(/\\r\\n/g, "\n")
                .replace(/\\n/g, "\n")
                .replace(/\\r/g, "\r")
                .replace(/\\t/g, "\t");
        }
        return normalized;
    }
    if (Array.isArray(value)) {
        return value.map((item) => normalizeEscapedToolStrings(item, key, toolName));
    }
    if (value && typeof value === "object") {
        const result = {};
        for (const [nestedKey, nestedValue] of Object.entries(value)) {
            result[nestedKey] = normalizeEscapedToolStrings(nestedValue, nestedKey, toolName);
        }
        return result;
    }
    return value;
}
function shouldDecodeEscapedWhitespace(key, toolName) {
    const normalizedKey = key?.replace(/[-_]/g, "").toLowerCase();
    if (["content", "contents", "text", "oldstring", "newstring"].includes(normalizedKey ?? "")) {
        return true;
    }
    return ["write", "edit"].includes(toolName.toLowerCase());
}
function mapStopReason(reason) {
    switch (reason) {
        case "stop":
            return "stop";
        case "length":
            return "length";
        case "function_call":
            return "toolUse";
        case "blacklist":
        case "error":
            return "error";
        default:
            return "stop";
    }
}
function parseUsage(rawUsage, model) {
    const promptTokens = asOptionalNumber(rawUsage.prompt_tokens) || 0;
    const completionTokens = asOptionalNumber(rawUsage.completion_tokens) || 0;
    const totalTokens = asOptionalNumber(rawUsage.total_tokens) || promptTokens + completionTokens;
    const usage = {
        input: promptTokens,
        output: completionTokens,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(model, usage);
    return usage;
}
function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : undefined;
}
function asOptionalString(value) {
    return typeof value === "string" ? value : undefined;
}
function asOptionalNumber(value) {
    return typeof value === "number" ? value : undefined;
}
function sanitizeSurrogates(text) {
    return text.replace(/[\uD800-\uDFFF]/g, "\uFFFD");
}
async function getErrorMessage(error) {
    if (error instanceof Error &&
        error.message &&
        error.message !== "[object ReadableStream]") {
        if (error.message !== "[object Object]") {
            return error.message;
        }
    }
    const response = asRecord(error)?.response;
    if (response) {
        const responseError = extractResponseErrorMessage(await readResponseData(asRecord(response)?.data));
        if (responseError) {
            return responseError;
        }
    }
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
function extractResponseErrorMessage(value) {
    if (typeof value === "string" && value.trim().length > 0) {
        return value;
    }
    const record = asRecord(value);
    if (!record) {
        return undefined;
    }
    for (const key of ["message", "error", "detail"]) {
        const candidate = record[key];
        if (typeof candidate === "string" && candidate.trim().length > 0) {
            return candidate;
        }
    }
    return undefined;
}
function isBrowserRuntime() {
    const scope = globalThis;
    return (typeof scope.window !== "undefined" && typeof scope.document !== "undefined");
}
async function readResponseData(value) {
    if (typeof value === "string") {
        return tryParseJson(value);
    }
    const webStream = asReadableStream(value);
    if (webStream) {
        const reader = webStream.getReader();
        const chunks = [];
        while (true) {
            const { done, value: chunk } = await reader.read();
            if (done)
                break;
            if (chunk)
                chunks.push(chunk);
        }
        const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const merged = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.length;
        }
        return tryParseJson(new TextDecoder().decode(merged));
    }
    const nodeStream = asNodeReadable(value);
    if (nodeStream) {
        let body = "";
        for await (const chunk of nodeStream) {
            body +=
                typeof chunk === "string"
                    ? chunk
                    : new TextDecoder().decode(chunk);
        }
        return tryParseJson(body);
    }
    return value;
}
function tryParseJson(value) {
    try {
        return JSON.parse(value);
    }
    catch {
        return value;
    }
}
function asReadableStream(value) {
    if (typeof ReadableStream === "undefined") {
        return undefined;
    }
    return value instanceof ReadableStream ? value : undefined;
}
function asNodeReadable(value) {
    if (!value || typeof value !== "object") {
        return undefined;
    }
    return Symbol.asyncIterator in value
        ? value
        : undefined;
}
