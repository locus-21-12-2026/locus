import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { runModel } from "../../scripts/local-model/client.mjs";

class LocalChat extends BaseChatModel {
  _llmType() { return "local"; }

  async _generate(messages, { signal }) {
    const { result, report, deferred } = await runModel({
      ...this.job, mode: "generate", input: messages.at(-1).content,
    }, { signal });
    console.log(JSON.stringify({ report, deferred }));
    if (deferred) throw Object.assign(new Error("Model unavailable"), { deferred });
    return { generations: [{ text: result, message: new AIMessage(result) }] };
  }
}

const [, , flag, model, weights, kv, overhead] = process.argv;
if (flag !== "--live" || !model || !overhead) {
  throw new Error("Usage: node examples/langchain/live.mjs --live model:tag weightsMiB kvMiB overheadMiB");
}
const chat = new LocalChat({});
chat.job = { model, weightsMiB: Number(weights), kvMiB: Number(kv), overheadMiB: Number(overhead) };
const controller = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort(new Error(name)));
try {
  await chat.invoke("The fictional project is Atlas. What is its name?", { signal: controller.signal });
  console.log("Live LangChain generation passed");
} catch (error) {
  console.error(JSON.stringify({ failure: error.message, report: error.report }));
  process.exitCode = error.deferred ? 2 : 1;
}
