import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

function jsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function textRes(txt, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => txt,
    json: async () => ({}),
  };
}

function basaltMetrics({ state = "reading", running = 1, decode = 0, prefill = 8000, prompt = 50023, generated = 0 } = {}) {
  const states = ["idle", "reading", "generating", "loading", "asleep", "unloaded"];
  return `# HELP basalt_requests_running Number of requests currently running.
# TYPE basalt_requests_running gauge
basalt_requests_running{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} ${running}
# HELP basalt_requests_waiting Number of requests waiting to be processed.
# TYPE basalt_requests_waiting gauge
basalt_requests_waiting{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} 0
# HELP basalt_slots_total Configured request slots across all workers.
# TYPE basalt_slots_total gauge
basalt_slots_total{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} 256
# HELP basalt_prompt_tokens_total Number of prefill tokens processed.
# TYPE basalt_prompt_tokens_total counter
basalt_prompt_tokens_total{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} ${prompt}
# HELP basalt_generation_tokens_total Number of generation tokens processed.
# TYPE basalt_generation_tokens_total counter
basalt_generation_tokens_total{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} ${generated}
# HELP basalt_prefix_cache_hit_tokens_total Number of prefix-cache hit tokens.
# TYPE basalt_prefix_cache_hit_tokens_total counter
basalt_prefix_cache_hit_tokens_total{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} 2000
# HELP basalt_decode_tokens_per_second Current live decode throughput in tokens per second.
# TYPE basalt_decode_tokens_per_second gauge
basalt_decode_tokens_per_second{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} ${decode}
# HELP basalt_prefill_tokens_per_second Current live prefill throughput in tokens per second.
# TYPE basalt_prefill_tokens_per_second gauge
basalt_prefill_tokens_per_second{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} ${prefill}
# HELP basalt_max_context_tokens Configured maximum context length in tokens.
# TYPE basalt_max_context_tokens gauge
basalt_max_context_tokens{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark"} 1048576
# HELP basalt_model_state Current model state (1 for active state).
# TYPE basalt_model_state gauge
${states.map((name) => `basalt_model_state{model_name="Qwen4-35B-A3B-NVFP4-Q8PLE-Spark",state="${name}"} ${name === state ? 1 : 0}`).join("\n")}
`;
}

test("Basalt health fingerprints the router and live gauges feed decode/prefill", async () => {
  let metrics = basaltMetrics();
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonRes({ status: "ok", service: "basalt", backends: 4 });
    }
    if (u.endsWith("/v1/models")) {
      return jsonRes({
        data: [
          { id: "qwen4-35b-a3b", owned_by: "bonellisystems" },
          { id: "qwen4-35b-a3b-auto", owned_by: "bonellisystems" },
        ],
      });
    }
    if (u.endsWith("/metrics?format=prometheus")) return textRes(metrics);
    return jsonRes({}, 404);
  };

  const reading = await probe.probe();
  assert.equal(reading.backend, "basalt");
  assert.equal(reading.available, true);
  assert.equal(reading.generationTps, 0);
  assert.equal(reading.prefillTps, 8000);
  assert.equal(reading.prefillTpsSource, "live");
  assert.equal(reading.prefillActive, true);
  assert.equal(reading.decodeActive, false);
  assert.equal(reading.requestsRunning, 1);
  assert.equal(reading.slotsTotal, 256);
  assert.equal(reading.contextLength, 1048576);
  assert.equal(reading.totalPromptTokens, 50023);
  assert.equal(reading.totalCachedTokens, 2000);
  assert.equal(reading.prefixCacheHitRate, 0.04);

  metrics = basaltMetrics({ state: "generating", decode: 183.7, prefill: 0, prompt: 50031, generated: 8 });
  const generating = await probe.probe();
  assert.equal(generating.generationTps, 183.7);
  assert.equal(generating.prefillTps, 0);
  assert.equal(generating.decodeActive, true);
  assert.equal(generating.prefillActive, false);
  assert.equal(generating.totalOutputTokens, 8);

  metrics = basaltMetrics({ state: "idle", running: 0, decode: 0, prefill: 0, prompt: 50031, generated: 8 });
  const idle = await probe.probe();
  assert.equal(idle.generationTps, 0);
  assert.equal(idle.prefillTps, 0);
  assert.equal(idle.decodeActive, false);
  assert.equal(idle.prefillActive, false);
  assert.equal(idle.slots.running, 0);
});

test("Basalt aggregate generation counter feeds benchmark token polling", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/metrics")) {
      return textRes("basalt_generation_tokens_total{model_name=\"qwen4\"} 4321\n");
    }
    return jsonRes({}, 404);
  };
  try {
    assert.equal(await readServerGenerationTokens("http://127.0.0.1:8888"), 4321);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a startup vLLM fallback self-heals to Basalt on the next health fingerprint", async () => {
  let healthReady = false;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return healthReady
        ? jsonRes({ status: "ok", service: "basalt", backends: 4 })
        : jsonRes({}, 503);
    }
    if (u.endsWith("/v1/models")) {
      return jsonRes({ data: [{ id: "qwen4-35b-a3b", owned_by: "bonellisystems" }] });
    }
    if (u.endsWith("/metrics?format=prometheus")) return textRes(basaltMetrics());
    return jsonRes({}, 404);
  };

  const first = await probe.probe();
  assert.equal(first.backend, "vllm");

  healthReady = true;
  probe._lastDetectAt = 0;
  const recovered = await probe.probe();
  assert.equal(recovered.backend, "basalt");
  assert.equal(recovered.contextLength, 1048576);
  assert.equal(recovered.slotsTotal, 256);
});

test("a Basalt backend hint on /v1/models repairs a stuck vLLM label immediately", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "vllm";
  probe.serverIsOpenAI = true;
  probe.authOpen = true;
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return jsonRes({
        data: [{ id: "qwen4-35b-a3b", owned_by: "bonellisystems", backend: "basalt" }],
      });
    }
    if (u.endsWith("/metrics?format=prometheus")) return textRes(basaltMetrics());
    return jsonRes({}, 404);
  };

  const snap = await probe.probe();
  assert.equal(snap.backend, "basalt");
  assert.equal(snap.contextLength, 1048576);
  assert.equal(snap.slotsTotal, 256);
});
