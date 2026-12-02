import { createLexicalCollection } from "../vendor/harnmem-core/dist/lexical-source.js";
import readline from "node:readline";

const index = createLexicalCollection({ sourceType: "raw_dialogue_round" });
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let size = 0;

function handle(message) {
  switch (message.op) {
    case "add":
      index.add({ id: message.id, body: message.body });
      size++;
      return { size };
    case "search":
      return index.search(String(message.query || ""), { limit: message.limit ?? size }).retrieval;
    case "truncate":
      index.truncate(message.length);
      size = message.length;
      return { size };
    case "size":
      return { size };
    default:
      throw new Error("unknown operation");
  }
}

input.on("line", (line) => {
  try {
    const result = handle(JSON.parse(line));
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message || error) }) + "\n");
  }
});
