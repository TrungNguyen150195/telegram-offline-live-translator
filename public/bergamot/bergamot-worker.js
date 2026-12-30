/**
 * Bergamot WASM translation worker (real MT engine, issue #2).
 *
 * Classic worker (importScripts) that loads the official
 * @browser/bergamot-translator WASM runtime and exposes a minimal
 * message protocol. The low-level API usage below mirrors the official
 * browsermt translator worker (npm @browsermt/bergamot-translator,
 * worker/translator-worker.js) — BlockingService + TranslationModel over
 * AlignedMemory — with models handed in as bytes from the on-device
 * model cache (no network fetch for models).
 *
 * Messages main -> worker:
 *   { type: 'init', glueUrl, wasmUrl }        once per worker
 *   { type: 'load', id, key, model, lex, vocab }   ArrayBuffers for one direction
 *   { type: 'translate', id, key, text }      single pass, one model
 *   { type: 'free' }
 *
 * worker -> main:
 *   { type: 'ready', id }  (id echoes the init request; also accepted without id)
 *   { type: 'loaded', id, key }
 *   { type: 'result', id, text }
 *   { type: 'error', id?, message }
 */
'use strict';

var Module = null;
var runtimeReady = null;
var service = null;
var models = new Map(); // key "from|to" -> TranslationModel

var GEMM_FALLBACKS = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback',
};

function send(msg) {
  self.postMessage(msg);
}

function fallbackGemm() {
  var mapping = {};
  Object.keys(GEMM_FALLBACKS).forEach(function (name) {
    mapping[name] = function () {
      // Resolved lazily: Module.asm exists only after runtime init.
      return Module.asm[GEMM_FALLBACKS[name]].apply(null, arguments);
    };
  });
  return mapping;
}

function init(options) {
  if (Module) return Promise.resolve();
  var wasmResponse = fetch(options.wasmUrl).then(function (res) {
    if (!res.ok) throw new Error('bergamot wasm fetch failed: HTTP ' + res.status);
    return res;
  });
  runtimeReady = new Promise(function (resolve, reject) {
    self.Module = {
      instantiateWasm: function (info, accept) {
        wasmResponse
          .then(function (response) {
            return WebAssembly.instantiateStreaming(response, Object.assign({}, info, { wasm_gemm: fallbackGemm() }));
          })
          .then(function (result) {
            accept(result.instance);
          })
          .catch(reject);
        return {};
      },
      onRuntimeInitialized: function () {
        resolve();
      },
    };
    self.importScripts(options.glueUrl);
  });
  return runtimeReady.then(function () {
    Module = self.Module;
    service = new Module.BlockingService({ cacheSize: 0 });
  });
}

function aligned(buffer, alignment) {
  var bytes = new Int8Array(buffer);
  var mem = new Module.AlignedMemory(bytes.byteLength, alignment);
  mem.getByteArrayView().set(bytes);
  return mem;
}

var DEFAULT_CONFIG =
  'beam-size: 1\n' +
  'normalize: 1.0\n' +
  'word-penalty: 0\n' +
  'cpu-threads: 0\n' +
  'gemm-precision: int8shiftAlphaAll\n' +
  'skip-cost: true\n' +
  'alignment: soft\n' +
  'quiet: true\n' +
  'quiet-translation: true\n' +
  'max-length-break: 128\n' +
  'mini-batch-words: 1024\n' +
  'workspace: 128\n' +
  'max-length-factor: 2.0\n';

function loadModel(msg) {
  if (!Module || !service) throw new Error('bergamot runtime not initialized');
  var modelMem = aligned(msg.model, 256);
  var lexMem = aligned(msg.lex, 64);
  var vocabMem = aligned(msg.vocab, 64);
  var vocabs = new Module.AlignedMemoryList();
  vocabs.push_back(vocabMem);
  var model = new Module.TranslationModel(DEFAULT_CONFIG, modelMem, lexMem, vocabs, null);
  models.set(msg.key, model);
}

function translate(msg) {
  var model = models.get(msg.key);
  if (!model) throw new Error('model not loaded for ' + msg.key);
  var input = new Module.VectorString();
  input.push_back(msg.text);
  var options = new Module.VectorResponseOptions();
  options.push_back({ alignment: false, html: false, qualityScores: false });
  var responses;
  try {
    responses = service.translate(model, input, options);
    return responses.get(0).getTranslatedText();
  } finally {
    input.delete();
    options.delete();
    if (responses && responses.delete) responses.delete();
  }
}

self.onmessage = function (ev) {
  var msg = ev.data || {};
  var id = msg.id;
  Promise.resolve()
    .then(function () {
      switch (msg.type) {
        case 'init':
          return init(msg);
        case 'load':
          loadModel(msg);
          return null;
        case 'translate':
          return { text: translate(msg) };
        case 'free':
          models.forEach(function (m) {
            m.delete();
          });
          models.clear();
          return null;
        default:
          throw new Error('unknown message type: ' + msg.type);
      }
    })
    .then(function (result) {
      if (msg.type === 'init') send({ type: 'ready', id: id }); // echo id: the client resolves the init handshake by id
      else if (msg.type === 'load') send({ type: 'loaded', id: id, key: msg.key });
      else if (msg.type === 'translate') send({ type: 'result', id: id, text: result.text });
    })
    .catch(function (err) {
      send({ type: 'error', id: id, message: String((err && err.message) || err) });
    });
};
