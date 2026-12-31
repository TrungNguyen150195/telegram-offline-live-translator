/**
 * Issue #28 (WD-7): session-level memory options for the ORT namespace we
 * hand to piper-tts-web. piper-tts-web@1.1.2 exposes NO session/arena options
 * (its OnnxWebRuntime calls `InferenceSession.create(voiceData[1])` with no
 * options at all), but it accepts an injectable `ort` namespace — so the only
 * REAL lever is wrapping `Ort.InferenceSession.create` on the ORT side and
 * injecting `{ enableCpuMemArena: false }` (an onnxruntime-web wasm-backend
 * session option, onnxruntime-common@1.20.1 InferenceSessionOptions — NOT a
 * piper-tts-web feature).
 *
 * Smoke-checked (Chrome headless + onnxruntime-web 1.20.1 wasm backend,
 * real vi_VN-25hours_single-low.onnx): sessions create fine with the option
 * and inference output is bit-identical (maxDiff 0) with arena on vs off.
 */


/**
 * Return a view of `ort` where `InferenceSession.create` always merges
 * `enableCpuMemArena: false` into the caller's options (existing options are
 * preserved; piper passes none). Proxy-based so `ort.env` and every other
 * member stay live references to the REAL namespace (the worker re-asserts
 * `env.wasm.wasmPaths` on the real Ort after engine construction).
 */
export function withoutCpuMemArena<T>(ort: T): T {
  return new Proxy(ort as unknown as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      if (prop !== 'InferenceSession') return Reflect.get(target, prop, receiver);
      const sessionNs = Reflect.get(target, prop, receiver) as Record<PropertyKey, unknown>;
      return new Proxy(sessionNs, {
        get(sTarget, sProp, sReceiver) {
          if (sProp !== 'create') return Reflect.get(sTarget, sProp, sReceiver);
          const create = Reflect.get(sTarget, 'create', sReceiver) as (...args: unknown[]) => unknown;
          return (arg: unknown, options?: Record<string, unknown>) =>
            create.call(sTarget, arg, { ...(options ?? {}), enableCpuMemArena: false });
        },
      });
    },
  }) as T;
}
