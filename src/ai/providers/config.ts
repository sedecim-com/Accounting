import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { boundedString, integerNumber, recordOf, urlString } from '../../utils/zod-compat.js';
import { REASONING_EFFORT_LEVELS } from './types.js';
import { RenewingHelperKey, runCredentialHelper, runCredentialHelperSync } from './credential-helper.js';
import { approvalMaterial, isApproved, isApprovedAsync, recordApprovals, type ApprovalKind } from '../../config/project-approvals.js';
import {
  ANTHROPIC_SIGN_IN, approveFolderUrls, credentialName, folderUrl, isFolderUrlApproved, originOf,
  type FolderUrl, type FolderUrlOptions,
} from './folder-url.js';
// NOTE: credential-state.ts imports this module too. Only functions cross, and
// both modules have loaded before either is called.
import { anthropicSdkSource } from './credential-state.js';
import { isLoaderVariable, loadedFolderEnv } from '../../config/env-file.js';
import { t } from '../../i18n/index.js';
import type { ProviderProfile, ResolvedProfile, VentanaContexto } from './types.js';
import { languageOfLocale, resolveLocale, type EntityLocale, type Locale } from '../../i18n/locale.js';
import { parseForClient } from '../../utils/zod-client-errors.js';

// ============================================================
// PROVIDER CONFIG
// Built-in profiles + configuration file + overrides.
// Precedence (standard practice for CLI harnesses):
//   --provider flag  >  env MNEMOSYNE_PROVIDER  >  config default_provider  >  'anthropic'
// and for the model: --model  >  config models.<profile>  >  the profile's model.
// API keys ALWAYS live in environment variables; the config
// only names the variable (api_key_env).
// Files: ./mnemosyne.config.json (project) > ~/.mnemosyne/config.json (user)
// ============================================================

// ============================================================
// REPRODUCIBILIDAD DEL PERFIL — lo que hace COMPARABLES dos corridas
//
// El arnés de evaluación (scripts/eval-clasificador.ts) anexa cada corrida a
// docs/evals/clasificador.jsonl y la compara contra la anterior del mismo
// proveedor+modelo: imprime «mejoró/empeoró» por clase. Esa flecha sólo
// significa algo si entre las dos corridas cambió el CLASIFICADOR y no el azar
// del muestreo. Sin temperatura fija y sin un id de modelo que no se mueva bajo
// los pies, dos corridas no son comparables NI EN PRINCIPIO, y la premisa del
// arnés está rota antes de empezar.
//
// MEDIDO, NO ARGUMENTADO. Tres corridas del MISMO caso, el mismo perfil y el
// mismo modelo (ollama · gemma4:26b, 2026-09-02, tests/golden/cfdi/pue-recibido)
// dieron global 0.750, 0.750 y 0.000: las dos primeras clasificaron con
// confianza 0.70 y 0.80, y la tercera ni siquiera clasificó — preguntó. No es
// que la calibración oscile en el tercer decimal: el RESULTADO de clase cambia
// entre corridas idénticas. Sobre eso el arnés estaba dispuesto a imprimir una
// flecha de tendencia. Llevaba un año sin ejecutarse y ese ruido no lo había
// visto nadie.
//
// Por eso cada perfil declara aquí su postura, y NINGUNO PUEDE CALLARSE: el
// campo es obligatorio en el tipo, así que un perfil nuevo sin declarar no
// compila. Un default silencioso sería justo el modo de fallo que esto viene a
// cerrar — el que dejó once perfiles sin un solo `temperature` durante un año.
// ============================================================

/**
 * `fijado`   — el muestreo se puede clavar; `temperature` dice en cuánto.
 * `no-admite` — el proveedor RECHAZA fijarlo, o el perfil no es evaluable en
 *               absoluto. `razon` dice cuál de las dos y por qué. No se finge
 *               una temperatura que la API devolvería como 400.
 */
export type PosturaMuestreo = 'fijado' | 'no-admite';

export interface Reproducibilidad {
  muestreo: PosturaMuestreo;
  /** Temperatura del clasificador. Presente si y sólo si muestreo === 'fijado'. */
  temperature?: number;
  /**
   * Id FECHADO del modelo, para pedir la misma instantánea en cada corrida en
   * vez de un alias que el proveedor repunta cuando quiere. `null` = este
   * perfil no fija ninguna; `razon` dice si es porque el proveedor no publica
   * instantáneas fechadas o porque nadie la ha establecido todavía.
   */
  instantanea: string | null;
  /** Por qué. Obligatoria y sustantiva: una postura sin motivo es una opinión. */
  razon: string;
}

export type PerfilReproducible = ProviderProfile & { reproducibilidad: Reproducibilidad };

// ============================================================
// VENTANA DE CONTEXTO — y por qué la ventana NO es el umbral
//
// El tipo vive en types.ts; aquí se declara perfil por perfil y se deriva el
// umbral de compactación. Dos decisiones que conviene no enterrar:
//
// 1) QUÉ SE DECLARA. Sólo un número que se pueda sostener. Ante la duda,
//    `desconocida` con su razón: equivocarse HACIA ARRIBA es el fallo caro
//    —el umbral queda por encima de lo que el proveedor acepta y la sesión
//    revienta igual que antes—, mientras que `desconocida` cae al respaldo
//    global de 150 000, o sea exactamente la conducta de hoy. De doce
//    perfiles, cinco traen número y siete dicen que no lo saben.
//
// 2) CUÁNTO DE LA VENTANA SE PUEDE LLENAR DE HISTORIA. La mitad, y el resto
//    es reserva. El número sale de lo que el umbral NO PUEDE VER, porque
//    estimateViewTokens sólo mide la vista de mensajes:
//      · las herramientas del arnés — MEDIDAS: 25 herramientas, 19 700
//        caracteres de esquema JSON ≈ 4 925 tokens que viajan en CADA
//        petición y que la vista no cuenta;
//      · los bloques de sistema — el rol, el catálogo de cuentas de la
//        entidad, el digest de memoria y las destrezas; miles de tokens más,
//        y crecen con la entidad;
//      · la respuesta, que ya viaja pedida en la petición: MAX_TOKENS es
//        16 000 en el runner Anthropic y 8 192 en el compatible;
//      · y lo que el turno añade DESPUÉS del chequeo: el umbral se mira
//        ANTES de que entre el mensaje del usuario, y el bucle agéntico
//        puede dar hasta 25 vueltas de herramienta con sus resultados.
//    Sumado sobre la ventana más pequeña que declaramos (32 768): 4 925 +
//    sistema + 8 192 de respuesta ya rozan la mitad. Por eso la mitad, y no
//    dos tercios.
//
// 3) EL UMBRAL SOLO NO BASTA. La compactación conserva una cola reciente
//    intacta de 20 000 tokens por omisión; con un umbral de 16 384 esa cola
//    se lo come entero y planCompaction devolvería null SIEMPRE: el paso
//    existiría y no sería ALCANZABLE. Por eso, cuando el umbral se deriva,
//    la cola se deriva con él (la mitad del umbral, nunca por encima de la
//    omisión del compactador). El `keep_recent_tokens` del operador sigue
//    ganando sobre esto igual que su `threshold_tokens`.
//
// LO QUE ESTO NO SABE: `--model` NO mueve la ventana. La declaración es del
// PERFIL, y quien cambia el modelo por bandera puede estar apuntando a uno de
// ventana distinta; el arnés no tiene de dónde deducirlo. Se prefiere dejar en
// pie la ventana declarada —siempre más prudente que el respaldo global en los
// perfiles pequeños, que es el caso que duele— y que quien sepa lo que hace
// mande con `compaction.threshold_tokens`, que gana sobre todo lo de aquí.
// ============================================================

/** Fracción de la ventana que puede ocupar la HISTORIA antes de compactar. */
export const FRACCION_VENTANA_COMPACTABLE = 0.5;

/**
 * La ventana como la EXIGE la tabla de fábrica: una unión discriminada, no el
 * `tokens?: number` suelto de types.ts.
 *
 * types.ts afirma en un comentario que `tokens` está «presente si y sólo si
 * postura === 'declarada'», y su tipo no lo sostiene: `{ postura: 'declarada' }`
 * sin tokens compilaba, y ese perfil derivaba `Math.floor(undefined * 0.5)` =
 * NaN como umbral. Un umbral NaN no apaga ruidosamente: `vista > NaN` es SIEMPRE
 * falso, así que la compactación automática quedaría apagada EN SILENCIO — justo
 * el modo de fallo que esta pieza existe para cerrar. La unión de abajo hace que
 * ese perfil no compile, y `desconocida` con tokens tampoco (un número que nadie
 * declara no es un dato). Anclada con @ts-expect-error en
 * tests/ai/providers/ventana-de-contexto.spec.ts: si alguien la afloja, el
 * typecheck de pruebas lo dice.
 *
 * La guarda de compactacionParaPerfil se queda igualmente, y no por duplicar:
 * `ventanaDe` va por listProfiles, cuyo tipo es ProviderProfile —sin ventana— y
 * que se AFIRMA con un cast a Partial<PerfilDeFabrica>. Lo que llega ahí está
 * aseverado, no probado, y una aseveración no es una garantía.
 */
export type VentanaDeFabrica =
  | { postura: 'declarada'; tokens: number; razon: string }
  | { postura: 'desconocida'; tokens?: undefined; razon: string };

/** Perfil de fábrica: declara su reproducibilidad Y su ventana. Sin excusa. */
export type PerfilDeFabrica = PerfilReproducible & { ventana: VentanaDeFabrica };

/**
 * ¿ENVÍAN YA EL MUESTREO los constructores de petición?
 *
 * HOY NO. `src/ai/agent.ts` (camino Anthropic) y `src/ai/providers/openai-compat.ts`
 * (camino OpenAI-compatible) arman el cuerpo de la petición sin `temperature`, y
 * ninguno de los dos está en la partición del paquete que declaró esta tabla. La
 * declaración de arriba es, por tanto, DECLARACIÓN: dice lo que cada proveedor
 * admite, no lo que hoy viaja por el cable.
 *
 * Esta bandera existe para que esa diferencia no se pudra en un comentario. El
 * arnés la lee y lo dice en voz alta en cada corrida, y
 * tests/ai/eval/arnes-cableado.spec.ts la contrasta contra los dos archivos
 * reales: si alguien cablea el muestreo y no la sube, rojo; si alguien la sube
 * sin cablearlo, rojo. Una nota que se invalida sola en vez de envejecer.
 *
 * TIPADA `boolean` A PROPÓSITO, no como el literal `false` que el valor sugiere:
 * con el literal, TypeScript da por muertas todas las ramas que dependen de que
 * algún día valga `true` —incluida la comparación de la bitácora, que se quedó
 * sin compilar— y el día que alguien la suba se encontraría con código que
 * nadie ha comprobado nunca. El tipo mantiene vivo el camino que la bandera
 * existe para abrir.
 */
export const MUESTREO_CABLEADO: boolean = false;

export const BUILTIN_PROFILES: Record<string, PerfilDeFabrica> = {
  anthropic: {
    type: 'anthropic',
    model: 'claude-opus-5',
    api_key_env: 'ANTHROPIC_API_KEY',
    note: 'Claude via the Anthropic API (default)',
    // Aquí el respaldo global no reventaba nada: sobraba. 150 000 sobre un
    // millón compactaba al 15% de la ventana y tiraba historia que cabía de
    // sobra —el fallo silencioso de la dirección contraria.
    ventana: {
      postura: 'declarada',
      tokens: 1_000_000,
      razon:
        'claude-opus-5 sirve una ventana de un millón de tokens. No es un número inferido: la ' +
        'API lo publica por modelo (GET /v1/models/{id} devuelve max_input_tokens), así que es ' +
        'comprobable contra el proveedor y no contra la memoria de nadie. Si la familia cambia, ' +
        'ese endpoint es donde se mira.',
    },
    // El perfil POR DEFECTO —el que el eval mide si nadie pasa --provider— es
    // el que menos puede fijarse. No es una omisión: es la API.
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      razon:
        'El SDK instalado lo dice en su propia deprecación de `temperature` ' +
        '(node_modules/@anthropic-ai/sdk, BetaMessageCreateParams): los modelos posteriores a ' +
        'Claude Opus 4.6 no admiten fijar la temperatura — se acepta 1.0 por compatibilidad y ' +
        'cualquier otro valor vuelve como 400. claude-opus-5 es posterior, así que temperatura 0 ' +
        'sería un error, no un ajuste. Tampoco hay instantánea que fijar: el id ya es exacto y ' +
        'Anthropic no publica variantes fechadas de esta familia (añadirle un sufijo de fecha da ' +
        'un modelo inexistente). Dos corridas de este perfil NO son comparables por construcción, ' +
        'y el arnés tiene que decirlo en vez de dibujar flechas.',
    },
  },
  hermes: {
    type: 'openai-compatible',
    model: 'Hermes-4-405B',
    base_url: 'https://inference-api.nousresearch.com/v1',
    api_key_env: 'NOUS_API_KEY',
    note: 'Hermes 4 via Nous Portal — standard function calling, the accounting tools work',
    ventana: {
      postura: 'declarada',
      tokens: 131_072,
      razon:
        'Hermes 4 405B es un afinado de Llama 3.1 405B, cuya ventana entrenada son 128k tokens; ' +
        'el afinado no la mueve. El portal podría servir menos y no lo publica, pero declarar ' +
        '128k ya es más prudente que el respaldo global de 150 000, que quedaría POR ENCIMA de ' +
        'la ventana del modelo base.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'Endpoint Chat Completions clásico: `temperature` es parámetro del cuerpo y 0 es el ' +
        'ajuste del clasificador. El alias del modelo nombra un peso fijo (405B), no un enrutador; ' +
        'no hay instantánea fechada que establecer.',
    },
  },
  'hermes-agent': {
    type: 'openai-compatible',
    model: 'hermes-agent',
    base_url: 'http://127.0.0.1:8642/v1',
    api_key_env: 'HERMES_AGENT_KEY',
    tools: false,
    note:
      'Local Hermes Agent (hermes gateway). WARNING: it runs ITS OWN tools server-side and does not ' +
      'return tool calls to the client — mnemosyne accounting tools are NOT invoked ' +
      'over this channel; it is generic chat/agent. For accounting with tools use "hermes".',
    ventana: {
      postura: 'desconocida',
      razon:
        'La pasarela decide qué modelo hay detrás del alias `hermes-agent` y no lo versiona hacia ' +
        'el cliente; su ventana la fija su propia configuración, invisible desde aquí. Además ' +
        'corre sus propias herramientas del lado del servidor, así que ni siquiera es la vista de ' +
        'este arnés la que llena ese contexto. Respaldo global.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      razon:
        'Antes que el muestreo falla el sujeto: `tools: false` porque la pasarela corre SUS ' +
        'propias herramientas del lado del servidor y no devuelve llamadas al cliente. Las ' +
        'herramientas contables nunca se invocan, así que este perfil no clasifica nada que el ' +
        'golden set pueda puntuar. No es evaluable, y fijarle una temperatura sugeriría que sí.',
    },
  },
  ollama: {
    type: 'openai-compatible',
    model: 'llama3.1',
    base_url: 'http://localhost:11434/v1',
    note: 'Local model via Ollama. Set "model" to an installed one that supports tools',
    // EL PERFIL QUE MOTIVÓ TODO ESTO. Con el umbral global de 150 000 la
    // sesión reventaba por contexto ANTES de que la compactación se disparara,
    // y el operador veía un error del proveedor donde había un problema de
    // diseño del arnés.
    ventana: {
      postura: 'declarada',
      tokens: 32_768,
      razon:
        'La ventana EFECTIVA de Ollama no es la del modelo: el servidor trunca a su `num_ctx` ' +
        '(4 096 por omisión; se sube con OLLAMA_CONTEXT_LENGTH o un Modelfile), y ese valor no se ' +
        'puede consultar desde aquí. Los 128k nominales de llama3.1 son inalcanzables en local por ' +
        'la caché KV mucho antes que por los pesos. 32 768 es un techo deliberado entre ambos: muy ' +
        'por debajo de lo nominal, muy por encima de la omisión, y siempre por debajo del respaldo ' +
        'global que era el error. Quien conozca su `num_ctx` manda con `compaction.threshold_tokens`.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'Servidor local con Chat Completions: acepta `temperature`, y al correr contra pesos ' +
        'locales el modelo no se mueve bajo los pies. La instantánea es la etiqueta que el usuario ' +
        'tenga instalada (`--model`), no algo que este perfil pueda fijar por él.',
    },
  },
  openai: {
    type: 'openai-compatible',
    model: 'gpt-5.1',
    base_url: 'https://api.openai.com/v1',
    api_key_env: 'OPENAI_API_KEY',
    max_tokens_param: 'max_completion_tokens',
    note: 'OpenAI via a project API key. A ChatGPT or Codex login is not accepted by the public API',
    ventana: {
      postura: 'desconocida',
      razon:
        'OpenAI publica la ventana por modelo y NADIE LA HA ESTABLECIDO AQUÍ. No se pone de ' +
        'memoria: este perfil apunta a un modelo de razonamiento cuya ventana total y cuyo límite ' +
        'de entrada no son el mismo número, y equivocarse hacia arriba deja el umbral por encima ' +
        'de lo que la API acepta. Hasta que alguien lo mire en la documentación del modelo que ' +
        'realmente usa, respaldo global.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      // MNE-001-449 (#644): decided again. The old reason said reasoning was on
      // by default, which is not true of gpt-5.1.
      razon:
        'gpt-5.1 razona con esfuerzo `none` por omisión (developers.openai.com/api/docs/models/' +
        'gpt-5.1, leída el 2026-11-20), y este perfil no declara otro. OpenAI documenta ' +
        '`temperature` con esfuerzo `none` sólo para GPT-5.2 en adelante (developers.openai.com/' +
        'api/docs/guides/latest-model?model=gpt-5.2, leída el 2026-11-20), y con cualquier otro ' +
        'esfuerzo la rechaza. Fijarla en gpt-5.1 sería afirmar algo que su proveedor no documenta: ' +
        'no se fija. Sin instantánea fechada establecida (la página lista gpt-5.1-2025-11-13).',
    },
  },
  // MNE-001-449 (#644): grok-4 named a slug xAI retired on 2026-05-15, which
  // it now serves with grok-4.3 at low effort. The owner chose «Salen sin
  // verificar»: the id ships with its page and the date it was read.
  grok: {
    type: 'openai-compatible',
    model: 'grok-4.3',
    base_url: 'https://api.x.ai/v1',
    api_key_env: 'XAI_API_KEY',
    reasoning_effort: 'low',
    note:
      'xAI Grok — OpenAI-compatible API. Model not verified live: grok-4.3 as ' +
      'docs.x.ai/developers/models/grok-4.3 lists it, read 2026-11-20',
    ventana: {
      postura: 'declarada',
      tokens: 200_000,
      razon:
        'grok-4.3 sirve 1 000 000 de tokens (docs.x.ai/developers/models/grok-4.3), pero xAI cobra ' +
        'todo el turno al doble cuando el prompt llega a 200 000 (docs.x.ai/developers/pricing, ' +
        'leídas el 2026-11-20). La ventana declarada se detiene en ese escalón para que la ' +
        'compactación corra antes de que el precio cambie. No verificado en vivo.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'Chat Completions de xAI acepta `temperature` hasta 1 (docs.x.ai/developers/model-' +
        'capabilities/text/best-practices, leída el 2026-11-20); 0 es el ajuste del clasificador, ' +
        'aunque xAI recomienda 0.7. El esfuerzo `low` es el que grok-4.3 usa por omisión y con el ' +
        'que xAI sirve el slug retirado (docs.x.ai/developers/migration/may-15-retirement); ' +
        'declararlo lo deja escrito y deja espacio bajo el tope de 8 192 tokens de salida. Sin ' +
        'instantánea fechada establecida. No verificado en vivo.',
    },
  },
  minimax: {
    type: 'openai-compatible',
    model: 'MiniMax-M2',
    base_url: 'https://api.minimax.io/v1',
    api_key_env: 'MINIMAX_API_KEY',
    note: 'MiniMax (global endpoint; for China change base_url to api.minimaxi.com/v1)',
    ventana: {
      postura: 'desconocida',
      razon:
        'La ventana de MiniMax-M2 la publica MiniMax por modelo y no se ha establecido aquí. Sin ' +
        'establecer, respaldo global.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'Endpoint Chat Completions: `temperature` es parámetro del cuerpo. El alias nombra una ' +
        'versión concreta del modelo (M2); sin instantánea fechada establecida.',
    },
  },
  qwen: {
    type: 'openai-compatible',
    model: 'qwen3-max',
    base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    api_key_env: 'DASHSCOPE_API_KEY',
    note: 'Qwen via DashScope compatible-mode (the API route used by Qwen Code)',
    ventana: {
      postura: 'desconocida',
      razon:
        'Mismo problema que su reproducibilidad: `qwen3-max` es un alias que DashScope repunta, y ' +
        'la ventana viaja con la instantánea concreta que sirva ese día. Un número fijo aquí ' +
        'envejecería sin avisar. Respaldo global hasta que se fije la instantánea.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'DashScope en modo compatible acepta `temperature` en el cuerpo. `qwen3-max` es un alias ' +
        'que DashScope repunta: la instantánea fechada existe del lado del proveedor y está SIN ' +
        'ESTABLECER aquí — hasta que se fije, dos corridas separadas en el tiempo pueden estar ' +
        'midiendo modelos distintos.',
    },
  },
  // MNE-001-449 (#644): gemini-2.5-pro is no longer served to new projects;
  // gemini-3.8-flash is the model Google recommends for them. Not verified
  // live, by the owner's choice («Salen sin verificar»).
  gemini: {
    type: 'openai-compatible',
    model: 'gemini-3.8-flash',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    api_key_env: 'GEMINI_API_KEY',
    reasoning_effort: 'low',
    note:
      'Google AI Studio (Gemini) — OpenAI-compatible endpoint. Model not verified live: ' +
      'gemini-3.8-flash as ai.google.dev/gemini-api/docs/models/gemini-3.8-flash lists it, read 2026-11-20',
    ventana: {
      postura: 'declarada',
      tokens: 1_048_576,
      razon:
        'gemini-3.8-flash admite 1 048 576 tokens de entrada y 65 536 de salida, según su ficha ' +
        '(ai.google.dev/gemini-api/docs/models/gemini-3.8-flash, leída el 2026-11-20), y la página ' +
        'de precios no le publica un escalón por tamaño de prompt. Aquí el respaldo global no ' +
        'sería peligroso sino desperdiciado. No verificado en vivo.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      razon:
        'La guía de Gemini 3.8 da `temperature`, `top_p` y `top_k` por obsoletos y pide quitarlos ' +
        '(ai.google.dev/gemini-api/docs/whats-new-gemini-3.8, leída el 2026-11-20): fijar uno ' +
        'sería pedir lo que Google retira. El esfuerzo `low` se declara porque el de omisión es ' +
        '`medium` y el pensamiento cuenta como salida bajo el tope de 8 192 tokens; la capa ' +
        'compatible acepta low, medium y high (ai.google.dev/gemini-api/docs/openai). No ' +
        'verificado en vivo.',
    },
  },
  // MNE-001-448 (#644 P8): NVIDIA's hosted API catalog, the model of the
  // owner's answer 1 of 16 Nov, shipped «sin verificar». NVIDIA's documentation
  // hosts did not resolve where this was built: the page is cited with the
  // date of the search extract it was read through. The host is a trial that
  // records inputs, so trial-endpoint.ts keeps it out of every unattended run
  // and out of failover, and behind a yes in chat and ask.
  nvidia: {
    type: 'openai-compatible',
    model: 'nvidia/nemotron-3-super-120b-a12b',
    base_url: 'https://integrate.api.nvidia.com/v1',
    api_key_env: 'NVIDIA_API_KEY',
    reasoning_effort: 'low',
    note:
      "NVIDIA's hosted API catalog: a trial for development and evaluation that records what it receives, " +
      'never for client data. Model not verified live: nvidia/nemotron-3-super-120b-a12b as ' +
      'docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-super-120b-a12b lists it, read through a search extract 2026-11-23',
    ventana: {
      postura: 'declarada',
      tokens: 262_144,
      razon:
        'Nemotron 3 Super se anuncia con hasta 1M de tokens (docs.api.nvidia.com/nim/reference/' +
        'nvidia-nemotron-3-super-120b-a12b, leída por extracto de búsqueda el 2026-11-23), pero el ' +
        'millón se enciende aparte y el endpoint alojado no publica su tope. 262 144 es su ventana ' +
        'nativa: declarar menos de lo anunciado compacta antes, que es la dirección segura. No ' +
        'verificado en vivo.',
    },
    reproducibilidad: {
      muestreo: 'fijado',
      temperature: 0,
      instantanea: null,
      razon:
        'Chat Completions acepta `temperature`, y 0 es el ajuste del clasificador, pero que el ' +
        'endpoint alojado acepte 0 no está confirmado: su referencia acota la temperatura en 1 y ' +
        'NVIDIA recomienda 1.0. `seed` es de mejor esfuerzo, los ids no tienen instantáneas ' +
        'fechadas y los endpoints gratuitos se retiran sin aviso. El esfuerzo `low` deja espacio ' +
        'bajo el tope de 8 192 tokens de salida. No verificado en vivo.',
    },
  },
  openrouter: {
    type: 'openai-compatible',
    model: 'openrouter/auto',
    base_url: 'https://openrouter.ai/api/v1',
    api_key_env: 'OPENROUTER_API_KEY',
    note: 'OpenRouter — one key, hundreds of models; change "model" to whichever you prefer',
    ventana: {
      postura: 'desconocida',
      razon:
        'Aquí no es que falte el dato: es que NO EXISTE uno solo. `openrouter/auto` elige modelo ' +
        'por petición, así que la ventana cambia entre turnos de la misma sesión. Declarar un ' +
        'número sería declarar el de un modelo que quizá no conteste el turno siguiente.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      razon:
        'Aquí la comparabilidad se rompe UN ESCALÓN ANTES que el muestreo: `openrouter/auto` es un ' +
        'enrutador que elige modelo por petición, así que dos corridas del «mismo proveedor+modelo» ' +
        'pueden haber preguntado a dos modelos distintos — y la bitácora las compararía como si ' +
        'fueran la misma. Fijar la temperatura no arreglaría eso. Para evaluar con OpenRouter hay ' +
        'que pasar `--model` con un modelo concreto; el perfil por omisión no es evaluable.',
    },
  },
  copilot: {
    type: 'openai-compatible',
    model: 'gpt-5.1',
    base_url: 'https://api.githubcopilot.com',
    api_key_env: 'COPILOT_API_TOKEN',
    note:
      'GitHub Copilot. WARNING: it does not use a classic API key — the token comes from the GitHub OAuth flow ' +
      '(short-lived and renewable); useful behind a proxy like copilot-api that refreshes it.',
    ventana: {
      postura: 'desconocida',
      razon:
        'Lo que Copilot sirve detrás del alias lo decide GitHub y no se versiona hacia el cliente; ' +
        'encima el proxy que renueva el token puede recortar el contexto por su cuenta. Dos capas ' +
        'que pueden mover la ventana sin avisar: no hay número que declarar.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      // MNE-001-449 (#644): rewritten with openai's reason, which it leans on.
      razon:
        'Mismo modelo que el perfil `openai` (gpt-5.1), con su misma razón: esfuerzo `none` por ' +
        'omisión, y `temperature` con `none` documentada sólo de GPT-5.2 en adelante ' +
        '(developers.openai.com/api/docs/guides/latest-model?model=gpt-5.2, leída el 2026-11-20). ' +
        'Encima, lo que Copilot sirve detrás de ese alias lo decide GitHub y no se versiona hacia ' +
        'el cliente. Dos capas de deriva, ninguna fijable desde aquí.',
    },
  },
  openclaw: {
    type: 'openai-compatible',
    model: 'openclaw:main',
    base_url: 'http://127.0.0.1:18789/v1',
    api_key_env: 'OPENCLAW_GATEWAY_TOKEN',
    tools: false,
    note:
      'Local OpenClaw gateway. Requires gateway.http.endpoints.chatCompletions.enabled=true ' +
      'in its config; the gateway token is an operator credential — loopback only. ' +
      'Like hermes-agent, it runs ITS OWN tools server-side: chat channel, no accounting tools.',
    ventana: {
      postura: 'desconocida',
      razon:
        'Como hermes-agent: `openclaw:main` nombra lo que la pasarela local tenga montado, y su ' +
        'ventana la fija la configuración de esa pasarela. Desde el arnés no se ve.',
    },
    reproducibilidad: {
      muestreo: 'no-admite',
      instantanea: null,
      razon:
        'Como hermes-agent: `tools: false`, la pasarela corre sus propias herramientas del lado del ' +
        'servidor y las contables nunca se invocan. No hay clasificación que puntuar, así que no ' +
        'hay muestreo que fijar.',
    },
  },
};

/**
 * La reproducibilidad DECLARADA de un perfil, o `null` si no la declara.
 *
 * Sólo los perfiles de fábrica la traen. Un perfil definido por el usuario en
 * mnemosyne.config.json devuelve `null` a propósito: el archivo de configuración
 * no tiene dónde declararla, y adivinarla por él sería inventar una garantía.
 * El arnés trata ese `null` como «sin garantía de comparabilidad» y lo dice.
 */
export function reproducibilidadDe(nombre: string): Reproducibilidad | null {
  return BUILTIN_PROFILES[nombre]?.reproducibilidad ?? null;
}

/**
 * La ventana DECLARADA del perfil que de verdad se va a usar, o `null` si el
 * perfil no declara ninguna.
 *
 * Va por listProfiles y NO por BUILTIN_PROFILES a propósito: un perfil del
 * archivo REEMPLAZA al de fábrica del mismo nombre (no se fusionan), así que
 * quien redefine `ollama` en su mnemosyne.config.json está apuntando a otro
 * servidor y heredarle en silencio la ventana del perfil de fábrica sería
 * afirmar de su montaje algo que nadie declaró. Ese caso cae al respaldo
 * global, que es la conducta previa: peor que hoy, nunca.
 */
export function ventanaDe(nombre: string, cwd = process.cwd()): VentanaContexto | null {
  const perfil = listProfiles(cwd).profiles[nombre] as Partial<PerfilDeFabrica> | undefined;
  return perfil?.ventana ?? null;
}

// Strict fail-closed schemas: an unknown key is ALWAYS a mistake (a typo like
// "api_key_evn" would otherwise silently fall back to defaults — the worst
// failure mode for a credential-bearing config). Rejecting loudly beats
// running on defaults the user did not choose.
const profileSchema = z
  .object({
    type: z.enum(['anthropic', 'openai-compatible']),
    model: boundedString({ min: 1 }),
    base_url: urlString().optional(),
    api_key_env: z.string().optional(),
    api_key_cmd: z.string().optional(),
    stream: z.boolean().optional(),
    /**
     * false = do NOT send `stream_options: { include_usage: true }` on
     * streamed requests. The default (absent/true) asks the server to report
     * token usage on the final streamed chunk; a few old local servers 400
     * on the unknown `stream_options` field — set stream_usage: false for
     * those. Non-streamed requests are unaffected.
     */
    stream_usage: z.boolean().optional(),
    max_tokens_param: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
    /** Sent only when declared (MNE-001-442); the openai SDK's own enum. */
    reasoning_effort: z.enum(REASONING_EFFORT_LEVELS).optional(),
    tools: z.boolean().optional(),
    headers: recordOf(z.string()).optional(),
    max_iterations: integerNumber().min(1).max(100).optional(),
    /**
     * Ordered failover chain: names of OTHER profiles to try when this one
     * fails with a failover-eligible error (see providers/failover.ts).
     * Validated lazily by resolveFailoverChain (existence, self-references,
     * cycles) so a chain naming a profile defined later in the file works.
     */
    failover: z.array(boundedString({ min: 1 })).optional(),
    /**
     * Per-profile skills allowlist: when present, it is the FINAL set of
     * firm skills the model may see (src/ai/skills/gating.ts). Absent =
     * every visible (ungated) skill.
     */
    skills: z.array(boundedString({ min: 1 })).optional(),
    note: z.string().optional(),
  })
  .strict();

const ingestSchema = z
  .object({
    auto_post: z.boolean().optional(),
    auto_post_min_confidence: z.number().min(0).max(1).optional(),
    auto_post_max_amount: z.number().positive().optional(),
  })
  .strict();

/**
 * A3 · E5.1-e: el presupuesto del agente. Sin sección budget no hay
 * límites y no se consulta gasto alguno (opt-in). on_exceed decide si al
 * cruzarlo se ADVIERTE o se CORTA; su omisión la resuelve la ruta: las
 * DESATENDIDAS cortan por defecto («solo avisa» significa que no hay tope).
 */
const budgetSchema = z
  .object({
    daily_usd: z.number().positive().optional(),
    monthly_usd: z.number().positive().optional(),
    on_exceed: z.enum(['warn', 'block']).optional(),
  })
  .strict();

/**
 * History-compaction settings. Auto-compaction is ON BY DEFAULT (see
 * resolveCompactionConfig): omitting the section compacts at ~150k
 * estimated tokens. `threshold_tokens: 0` disables auto-compaction
 * explicitly (manual /compact still works).
 */
const compactionSchema = z
  .object({
    /** Auto-compact above this many estimated in-flight tokens; 0 = off. */
    threshold_tokens: integerNumber().min(0).optional(),
    /** Intact recent tail the compaction must keep. */
    keep_recent_tokens: integerNumber().min(1).optional(),
    /** Identifier survival policy; only 'strict' exists today. */
    identifier_policy: z.enum(['strict']).optional(),
    /**
     * Tope de TURNOS DE DESCARGA DE MEMORIA por sesión. Ver
     * MAX_DESCARGAS_MEMORIA_POR_SESION: 0 apaga la descarga automática, un
     * número grande devuelve la conducta de una por compactación.
     * The largest accepted is 2^53 - 1 (T2, see configFileSchema).
     */
    max_memory_flushes: integerNumber().min(0).optional(),
  })
  .strict();

/**
 * Which due jobs `jobs run-due` spends its operator's credential on
 * (MNE-001-453, #646): `adopted` runs only the jobs that operator adopted
 * (`jobs adopt`, src/ai/jobs/adoption.ts); `all` runs every due job of the
 * entity. Unset behaves as `all` and the tick names the jobs it ran that its
 * operator has not adopted. Read by `readRunDueScope` from the operator's OWN
 * file only: a committed project file must not decide whose credential is spent.
 */
export const RUN_DUE_SCOPES = ['adopted', 'all'] as const;

const jobsSchema = z
  .object({
    run_due: z.enum(RUN_DUE_SCOPES).optional(),
  })
  .strict();

/**
 * Whether a shared project file's `api_key_cmd` may run (MNE-001-452, #645):
 * `approved` (the default) runs the ones its person approved with
 * `mnemosyne providers approve`; `never` runs none. Read by
 * `readProjectHelperPolicy` from the person's OWN file only.
 */
export const PROJECT_HELPER_POLICIES = ['approved', 'never'] as const;
export type ProjectHelperPolicy = (typeof PROJECT_HELPER_POLICIES)[number];

// CONTRACT: what a mnemosyne.config.json may hold, and the prose that refuses
// it, pinned by tests/ai/providers/config-contract.spec.ts (#367). The optional
// `models` map (MNE-001-441, #644) and a profile's optional `reasoning_effort`
// (MNE-001-442) are compatible additions: a file without them loads as before,
// and a reverted build refuses a file that carries them. Two
// tightenings of the Zod 4 migration reach it, declared in catalog-info.yaml
// under provides.cli, each row of that spec with a zod 3 and a zod 4 answer:
//   T1  JSON 1e999 (Infinity), which zod 3 loaded as a number, is refused as
//       budget.daily_usd, budget.monthly_usd and ingest.auto_post_max_amount.
//       Their readers (budgetFileValues, ingestFileValues and
//       resolveIngestThresholds) already treated it as unset; now the file
//       is refused instead.
//   T2  an integer beyond 2^53 - 1, which JSON cannot carry exactly, is refused
//       as compaction.threshold_tokens, keep_recent_tokens and
//       max_memory_flushes.
// Either way the file is quarantined like any invalid one, and every command
// that reads the config says which key to fix. Where zod 3 already refused
// 1e999 (a field that is not a number, an integer, a bound it breaks), the
// message is zod 3's.
export const configFileSchema = z
  .object({
    /** Language for the AGENT's responses (CLI UI is English). Default: es. */
    language: z.enum(['en', 'es']).optional(),
    /**
     * Locale del USUARIO — el idioma en que le habla el binario y, de rebote,
     * las convenciones con que se imprime lo que lee (I6). NO es la jurisdicción
     * de la entidad, que es la que fija moneda y calendario fiscal, y no toca lo
     * que se entrega a una autoridad. Precedencia completa y alias aceptados en
     * `src/i18n/locale.ts`.
     *
     * CADENA LIBRE Y NO UN `z.enum`, a propósito. El enum tendría que repetir
     * aquí la tabla de alias (`es`, `en`) y la insensibilidad a mayúsculas que
     * ya vive en `normalizeLocale`, y dos tablas del mismo dato se separan: la
     * primera vez que entrara un locale nuevo por un lado, el otro lo
     * rechazaría. Además el esquema es `.strict()` y falla CERRADO: un `es_MX`
     * mal tecleado en una clave de PRESENTACIÓN tumbaría todos los comandos,
     * incluidos los que no imprimen un solo número formateado. Aquí se acepta la
     * cadena; `normalizeLocale` la juzga y avisa, y el escalón siguiente manda.
     */
    locale: z.string().optional(),
    /**
     * Inquilino (despacho) por defecto — el TERCER escalón de la precedencia
     * que publica docs/cli-command-catalog.md §3.1: bandera > MNEMOSYNE_TENANT
     * > config de proyecto > config de usuario. Existía en el contrato y no
     * en el esquema, así que el escalón no se podía honrar: quien trabaja un
     * despacho por repositorio tenía que ponerlo en el entorno.
     *
     * `loadConfigFile` ya resuelve proyecto-antes-que-usuario leyendo el
     * PRIMER archivo que existe, así que los dos escalones de config salen
     * de aquí en el orden publicado.
     */
    tenant: z.string().optional(),
    default_provider: z.string().optional(),
    providers: recordOf(profileSchema).optional(),
    /**
     * The model a person chose for a profile, by profile name (MNE-001-441):
     * `{ "gemini": "<model id>" }`. listProfiles applies it to the effective
     * profile of that name, so a built-in keeps its declared window and
     * posture instead of being copied whole. Precedence: --model, then
     * models.<profile>, then the profile's own `model`. A name that is neither
     * a built-in nor a profile of the same file is refused, with the names.
     */
    models: recordOf(boundedString({ min: 1 })).optional(),
    ingest: ingestSchema.optional(),
    budget: budgetSchema.optional(),
    compaction: compactionSchema.optional(),
    jobs: jobsSchema.optional(),
    project_helpers: z.enum(PROJECT_HELPER_POLICIES).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const known = [...Object.keys(BUILTIN_PROFILES), ...Object.keys(config.providers ?? {})];
    for (const name of Object.keys(config.models ?? {})) {
      if (known.includes(name)) continue;
      ctx.addIssue({
        code: 'custom',
        path: ['models', name],
        message: `"${name}" is not a profile. Known: ${[...new Set(known)].join(', ')}`,
      });
    }
  });

export type MnemosyneConfig = z.infer<typeof configFileSchema>;

/**
 * The HUMAN's own configuration file: the one that follows the person from one
 * repository to the next, as opposed to the project's `mnemosyne.config.json`,
 * which is versioned and shared with whoever clones it.
 *
 * It is a function and not a literal because two places in this module need the
 * same path and they must not drift: the reader (`configFilePaths`) and the
 * writer (`setUserLocale`). `src/i18n/locale.ts` spells it out a third time on
 * purpose — importing this module from there would close a cycle, and its own
 * comment says so — so the duplication that remains is one the compiler cannot
 * remove, not one nobody noticed.
 */
export function userConfigPath(home = os.homedir()): string {
  return path.join(home, '.mnemosyne', 'config.json');
}

export function legacyUserConfigPath(home = os.homedir()): string {
  return path.join(home, '.mnemosine', 'config.json');
}

function activeUserConfigPath(home = os.homedir()): string {
  const primary = userConfigPath(home);
  if (fs.existsSync(primary)) return primary;
  const legacy = legacyUserConfigPath(home);
  return fs.existsSync(legacy) ? legacy : primary;
}

export type RunDueScope = (typeof RUN_DUE_SCOPES)[number] | 'unset';

export interface RunDueSetting {
  readonly scope: RunDueScope;
  /** The operator's own file, the only one read. */
  readonly file: string;
  /** True when ./mnemosyne.config.json carries `jobs.run_due`, which is not read. */
  readonly projectCarriesKey: boolean;
}

/**
 * `jobs.run_due` from ~/.mnemosyne/config.json alone (MNE-001-453). It cannot go
 * through `loadConfigFile`, which reads only the first file that exists, project
 * first: the setting belongs to whoever runs the tick, like the locale does
 * (`describeLocale`). A file that does not parse, or a value that is neither,
 * throws naming the file, the key and its two values.
 */
export function readRunDueScope(options: { home?: string; cwd?: string } = {}): RunDueSetting {
  const primary = userConfigPath(options.home);
  const legacy = legacyUserConfigPath(options.home);
  const file = fs.existsSync(primary) ? primary : fs.existsSync(legacy) ? legacy : primary;
  const cwd = options.cwd ?? process.cwd();
  const projectCarriesKey =
    projectSetsRunDue(path.join(cwd, 'mnemosyne.config.json')) ||
    projectSetsRunDue(path.join(cwd, 'mnemosine.config.json'));
  if (!fs.existsSync(file)) return { scope: 'unset', file, projectCarriesKey };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Invalid configuration in ${file}: ${(err as Error).message}`);
  }
  const jobs = (raw as { jobs?: unknown } | null)?.jobs;
  if (jobs === undefined) return { scope: 'unset', file, projectCarriesKey };
  const parsed = jobsSchema.safeParse(jobs);
  if (!parsed.success) {
    throw new Error(
      `Invalid configuration in ${file}: jobs.run_due must be "adopted" or "all" (or be left out); ` +
        `got ${JSON.stringify(jobs)}`
    );
  }
  return { scope: parsed.data.run_due ?? 'unset', file, projectCarriesKey };
}

function projectSetsRunDue(file: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as { jobs?: { run_due?: unknown } } | null;
    return raw?.jobs?.run_due !== undefined;
  } catch {
    return false;
  }
}

export function configFilePaths(cwd = process.cwd()): string[] {
  return [
    path.join(cwd, 'mnemosyne.config.json'),
    path.join(cwd, 'mnemosine.config.json'),
    userConfigPath(),
    legacyUserConfigPath(),
  ];
}

/**
 * Copies an invalid config file aside before we throw, so the user can inspect
 * (and diff) exactly what was rejected. OpenClaw pattern: a config that EXISTS
 * but is invalid must never be silently replaced by defaults — the throw fails
 * closed, and the quarantine copy preserves the evidence even if someone later
 * "fixes" the original by deleting it. Best-effort: quarantine failure must not
 * mask the real validation error.
 *
 * Named by content hash so retries are idempotent: the same invalid content
 * always maps to the same .rejected-<hash> file (no per-run litter), while a
 * differently-broken config still gets its own copy.
 */
function quarantineInvalidConfig(file: string): string | null {
  try {
    const content = fs.readFileSync(file);
    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
    const target = `${file}.rejected-${hash}`;
    if (!fs.existsSync(target)) fs.copyFileSync(file, target);
    return target;
  } catch {
    return null;
  }
}

/**
 * Loads the first existing configuration file (project > user).
 *
 * SECURITY / CONTRACT (catalog-info.yaml, provides.cli; MNE-001-452, #645): a
 * project file that carries a credential written by hand is refused, failing
 * closed, with no setting that changes it; the message names each field and
 * never its value, and no `.rejected-` copy is kept, since it would be one
 * more file holding the secret. Credentials are each person's own.
 */
export function loadConfigFile(cwd = process.cwd()): { config: MnemosyneConfig; source: string | null } {
  const [projectFile, legacyProjectFile, ownFile, legacyOwnFile] = configFilePaths(cwd);
  if (fs.existsSync(projectFile)) return { config: readConfigAt(projectFile, true), source: projectFile };
  if (fs.existsSync(legacyProjectFile)) return { config: readConfigAt(legacyProjectFile, true), source: legacyProjectFile };
  if (fs.existsSync(ownFile)) return { config: readConfigAt(ownFile, false), source: ownFile };
  if (fs.existsSync(legacyOwnFile)) return { config: readConfigAt(legacyOwnFile, false), source: legacyOwnFile };
  return { config: {}, source: null };
}

/** One config file, validated (and, for a project file, checked for credentials) or thrown. */
function readConfigAt(file: string, isProject: boolean): MnemosyneConfig {
  let text = '';
  let raw: unknown;
  try {
    text = fs.readFileSync(file, 'utf-8');
    raw = JSON.parse(text);
  } catch (err) {
    // A project file that does not parse may still hold a key: no copy of it.
    const quarantined = isProject && textMayHoldCredential(text) ? null : quarantineInvalidConfig(file);
    throw new Error(
      `Invalid configuration in ${file}: ${(err as Error).message}` +
        (quarantined ? ` (rejected copy kept at ${quarantined})` : '')
    );
  }
  // Checked BEFORE the schema, so a file that fails both leaves no
  // `.rejected-` copy of the credential either.
  const handWritten = isProject ? projectFileCredentialFields(raw) : [];
  if (handWritten.length > 0) {
    throw new Error(
      `Refusing ${file}: ${handWritten.join(', ')} ${handWritten.length === 1 ? 'holds' : 'hold'} a credential ` +
        'written by hand. A project file is shared with whoever clones it, and a credential is each ' +
        "person's own: put it in your shell or ~/.mnemosyne/.env and name its variable in api_key_env, " +
        'or move the profile to ~/.mnemosyne/config.json.'
    );
  }
  const parsed = parseForClient(configFileSchema, raw);
  if (!parsed.success) {
    const issues = parsed.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    const quarantined = quarantineInvalidConfig(file);
    throw new Error(
      `Invalid configuration in ${file}: ${issues}` +
        (quarantined ? ` (rejected copy kept at ${quarantined})` : '')
    );
  }
  return parsed.data;
}

// A key's shape ANYWHERE in a value (the writer's prefixes, unanchored): not
// after a letter or digit, and followed by at least 16 key characters, so a
// profile or vault item called «xai-key» is not one.
const KEY_SHAPE_RE =
  /(?<![A-Za-z0-9])(?:sk-|ghp_|gho_|ghu_|github_pat_|xoxb-|AKIA|eyJ|nvapi-|xai-|AIza|gsk_|hf_|pplx-)[A-Za-z0-9_-]{16,}/;
// A header (or URL query) NAME that carries authentication, matched by
// segment so «x-portkey-provider» is not one: its value is sent as written,
// never read as a variable name, so any value of it is a credential.
const AUTH_NAME_RE = /(^|[-_])(auth|authorization|key|apikey|api-key|token|secret|cookie|password)([-_]|$)/i;

function urlCarriesCredential(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.username || u.password) return true;
    for (const name of u.searchParams.keys()) if (AUTH_NAME_RE.test(name)) return true;
  } catch {
    // The schema refuses a value that is not a URL.
  }
  return KEY_SHAPE_RE.test(url);
}

// The two key names of the schema that name a variable or a command, not a credential.
const SCHEMA_KEY_NAMES: ReadonlySet<string> = new Set(['api_key_env', 'api_key_cmd']);

/** Text that does not parse as JSON may still hold a key, or an auth-named field such as "Authorization". */
function textMayHoldCredential(text: string): boolean {
  if (KEY_SHAPE_RE.test(text)) return true;
  // The quote is \x22 so the comment stripper the criteria read through (it knows
  // strings, not regex literals) does not take it for an open string.
  for (const m of text.matchAll(/\x22([^\x22\\]{1,128})\x22\s*:/g)) {
    if (!SCHEMA_KEY_NAMES.has(m[1]) && AUTH_NAME_RE.test(m[1])) return true;
  }
  return false;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const keyShaped = (v: unknown): boolean => typeof v === 'string' && KEY_SHAPE_RE.test(v);

/**
 * The fields of a project file that carry a credential written by hand (names
 * only). Reads the file as parsed JSON, before the schema, so a file that also
 * breaks the schema is judged the same way.
 */
export function projectFileCredentialFields(config: unknown): string[] {
  const fields: string[] = [];
  const root = asRecord(config);
  for (const [name, entry] of Object.entries(asRecord(root.providers))) {
    const p = asRecord(entry);
    const at = `providers.${name}`;
    for (const [header, value] of Object.entries(asRecord(p.headers))) {
      const text = typeof value === 'string' ? value : '';
      if (AUTH_NAME_RE.test(header) || BEARER_VALUE_RE.test(text) || KEY_SHAPE_RE.test(text)) {
        fields.push(`${at}.headers.${header}`);
      }
    }
    for (const field of ['api_key_cmd', 'model', 'api_key_env'] as const) {
      if (keyShaped(p[field])) fields.push(`${at}.${field}`);
    }
    if (typeof p.base_url === 'string' && urlCarriesCredential(p.base_url)) fields.push(`${at}.base_url`);
  }
  for (const [name, model] of Object.entries(asRecord(root.models))) {
    if (keyShaped(model)) fields.push(`models.${name}`);
  }
  return fields;
}

/**
 * Effective profiles: built-ins + file. A file profile REPLACES the
 * built-in of the same name (no merging): inheriting invisible fields
 * like api_key_env or tools=false would produce behaviors impossible
 * to disable from the config.
 */
export function listProfiles(cwd = process.cwd()): {
  profiles: Record<string, ProviderProfile>;
  defaultName: string;
  source: string | null;
  /** The file each profile was read from; null for a built-in. */
  origins: Record<string, string | null>;
  /** The winning file's content (what `source` holds), for its other keys. */
  config: MnemosyneConfig;
  /** ~/.mnemosyne/config.json as parsed here, or null when it does not exist: read once per call. */
  own: MnemosyneConfig | null;
} {
  const { config, source } = loadConfigFile(cwd);
  const profiles: Record<string, ProviderProfile> = { ...BUILTIN_PROFILES };
  const origins: Record<string, string | null> = Object.fromEntries(Object.keys(profiles).map((n) => [n, null]));
  // MNE-001-452: the person's own profiles stay available beneath a project
  // file's, so a shared file cannot hide their helpers. Only `providers` and
  // `models` layer; every other key keeps the first file that exists.
  const ownFile = activeUserConfigPath();
  const beneath = source !== ownFile && fs.existsSync(ownFile) ? readConfigAt(ownFile, false) : null;
  const own = source === ownFile ? config : beneath;
  const layers: Array<[MnemosyneConfig, string | null]> = beneath ? [[beneath, ownFile]] : [];
  layers.push([config, source]);
  for (const [layer, file] of layers) {
    for (const [name, profile] of Object.entries(layer.providers ?? {})) {
      profiles[name] = profile;
      origins[name] = file;
    }
    // The schema already refused a name that matches no profile.
    for (const [name, model] of Object.entries(layer.models ?? {})) {
      profiles[name] = { ...profiles[name], model };
    }
  }
  const defaultName =
    process.env.MNEMOSYNE_PROVIDER || process.env.MNEMOSINE_PROVIDER || config.default_provider || 'anthropic';
  return { profiles, defaultName, source, origins, config, own };
}

/**
 * The profile exists but has no credential to call it with. `ingest` reads it
 * as «no model provider» and runs the deterministic layer alone (#319).
 */
export class MissingProviderCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingProviderCredentialError';
  }
}

/**
 * SECURITY: the installation's own secrets, which a profile may never name as
 * its `api_key_env`. resolveProfile would read the variable and send it as a
 * bearer token to the profile's `base_url`, so a project file could hand the
 * database password or the encryption key to any host. The four the plan names
 * plus the others `.env.example` documents as this installation's secrets; the
 * wider case (any variable to any host) is the follow-up issue's (#644).
 * CONTRACT (catalog-info.yaml, provides.cli): such a profile is refused.
 */
export const INSTALLATION_SECRET_VARIABLES: ReadonlySet<string> = new Set([
  'DATABASE_URL',
  'MIGRATION_DATABASE_URL',
  'BACKUP_DATABASE_URL',
  'TEST_ADMIN_DATABASE_URL',
  'DATABASE_SSH_KEY',
  'ENCRYPTION_KEY',
  'JWT_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'AUTH_OIDC_WEB_CLIENT_SECRET',
  'PAC_PASSWORD',
  'PLAID_SECRET',
  'ZKVERIFY_API_KEY',
]);

/** True when `api_key_env` names one of the installation's own secrets (any case). */
export function isInstallationSecretVariable(variable: string | undefined): boolean {
  return !!variable && INSTALLATION_SECRET_VARIABLES.has(variable.toUpperCase());
}

/**
 * The profile names an installation secret as its key. Deliberately NOT a
 * MissingProviderCredentialError: `ingest` must fail loudly on it instead of
 * reading it as «no model provider», and failover must not move past it.
 */
export class NotAProviderCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAProviderCredentialError';
  }
}

// ─── What a shared project file may run (MNE-001-452, #645) ───

/**
 * A shared project file asked for something its person has not approved.
 * Not a MissingProviderCredentialError: `ingest` fails loudly on it. A
 * failover walk skips it as `unconfigured`, with nothing run or sent
 * (MNE-001-447).
 */
export type ProjectRefusalCode = 'helper_unapproved' | 'helper_never' | 'helper_unbindable' | 'pair_unapproved';

export class ProjectFileRefusalError extends Error {
  /** Which refusal, for a machine: the message is prose. */
  readonly code: ProjectRefusalCode;
  constructor(code: ProjectRefusalCode, message: string) {
    super(message);
    this.name = 'ProjectFileRefusalError';
    this.code = code;
  }
}

/** True when a profile was read from a project file, not the person's own or a built-in. */
export function isProjectOrigin(origin: string | null | undefined, home = os.homedir()): origin is string {
  return !!origin && origin !== userConfigPath(home) && origin !== legacyUserConfigPath(home);
}

const ANTHROPIC_DEFAULT_URL = 'https://api.anthropic.com';
const OPENAI_DEFAULT_URL = 'https://api.openai.com/v1';

/**
 * Where a profile's credential really goes, as origins (scheme and host), the
 * way the code that sends it resolves them (MNE-001-452). An openai-compatible
 * session passes `base_url`, and without one the `openai` SDK reads
 * OPENAI_BASE_URL (openai-client.ts). An anthropic session never passes
 * `base_url`, so the SDK reads ANTHROPIC_BASE_URL (index.ts), while the probe
 * sends the same key to `base_url` (probe.ts): both are destinations. The
 * folder's ./.env is already in `env` (src/config/index.ts).
 */
export function profileDestinations(
  profile: Pick<ProviderProfile, 'type' | 'base_url'>,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const read = (v: string | undefined) => v?.trim() || undefined;
  const urls =
    profile.type === 'anthropic'
      ? [read(env.ANTHROPIC_BASE_URL) ?? ANTHROPIC_DEFAULT_URL, profile.base_url ?? ANTHROPIC_DEFAULT_URL]
      : [profile.base_url ?? read(env.OPENAI_BASE_URL) ?? OPENAI_DEFAULT_URL];
  return [...new Set(urls.map(originOf))].sort();
}

// A project api_key_cmd is accepted only in a shape whose code mnemosyne can
// bind (MNE-001-452, third review): an ALLOWLIST, failing closed, because
// every denylist of shell forms leaked. Tokens are split on single spaces and
// may hold only these characters: no quote, backslash, $, backtick, glob,
// redirection, ;, &, |, tab or newline can reach the shell.
const HELPER_TOKEN_RE = /^[A-Za-z0-9_./:=@%+,-]+$/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./:@%+,-]*$/;
/**
 * Shape b: an interpreter, under any versioned name (python3.12, nodejs),
 * runs only the project script that is its very next token. Anywhere else it
 * is refused, so `python3.12 -m` cannot pass as a PATH command.
 */
const HELPER_INTERPRETER_RE = /^(python|pypy|node|nodejs|ruby|perl|php|bash|sh|zsh|dash|ksh|lua)[0-9.]*$/;
/** `env` names that steer a loader or a startup file, refused whatever their value. */
const HELPER_REFUSED_ENV_RE = /^(PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PYTHON.*|PERL5.*|RUBY.*|GIT_.*|HOME|XDG_.*)$/;

/** The environment a project helper runs with: this process's, without the loader variables. */
export function projectHelperEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isLoaderVariable(name)));
}
/**
 * Never a PATH command (shape c): each runs code it finds in the project on
 * its own (a task or package runner, a build tool, a shell, an interpreter
 * that is not in shape b), or runs another command given as its arguments.
 */
const HELPER_REFUSED_COMMANDS: ReadonlySet<string> = new Set([
  'npm', 'pnpm', 'yarn', 'npx', 'bun', 'bunx', 'deno', 'make', 'gmake', 'just', 'rake', 'task', 'gradle', 'gradlew',
  'mvn', 'mvnw', 'ant', 'sbt', 'cargo', 'go', 'dotnet', 'bazel', 'cmake', 'ninja', 'meson', 'docker', 'docker-compose',
  'podman', 'poetry', 'pipenv', 'uv', 'uvx', 'pip', 'tox', 'nox', 'invoke', 'bundle', 'composer', 'php', 'lua',
  'Rscript', 'java', 'tsx', 'ts-node', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'pwsh', 'osascript', 'awk',
  'env', 'xargs', 'parallel', 'sudo', 'doas', 'su', 'eval', 'exec', 'source', '.', 'cd', 'pushd', 'command',
  'builtin', 'nohup', 'time', 'nice', 'timeout', 'stdbuf', 'setsid', 'watch', 'chroot',
  'pytest', 'jest', 'vitest', 'mocha', 'eslint', 'prettier', 'tsc', 'git', 'rails', 'mise', 'direnv', 'asdf',
]);

/** Where the shell finds a bare command through PATH (an empty entry is the folder itself), or null. */
function resolveThroughPath(command: string, dir: string, pathVar: string | undefined): string | null {
  for (const entry of (pathVar ?? '').split(':')) {
    const candidate = path.resolve(dir, entry, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      // The real path, so a PATH entry that is a symlink into the project is seen as inside it.
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {
      // Not there: the next entry.
    }
  }
  return null;
}
const MAX_HASHED_BYTES = 2 * 1024 ** 3;

/** SHA-256 of a regular file, read in chunks; null when it cannot be read whole. */
function hashRegularFile(target: string): string | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > MAX_HASHED_BYTES) return null;
    fd = fs.openSync(target, 'r');
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.alloc(1024 * 1024);
    for (let n = fs.readSync(fd, chunk); n > 0; n = fs.readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

type Binding = { files: string[] } | { unbindable: string };

/**
 * What a project api_key_cmd runs, resolved from the folder the helper runs
 * in (the project file's own folder, unresolved: mnemosyne's cwd there), or
 * why it cannot be approved. Accepted, optionally after `env NAME=value…`:
 *   a) a project script run directly: `./tools/key.sh [args]`;
 *   b) an interpreter (HELPER_INTERPRETER_RE) and a project script as its very
 *      next token (no flag before it): `sh tools/key.sh [args]`;
 *   c) a PATH command not in HELPER_REFUSED_COMMANDS, bound by name.
 * A script is bound by `<real path>:<sha256>`. No argument may touch a path
 * of the project; one that does not exist yet is bound as `<path>:absent`,
 * so a file created there later asks again.
 */
function helperBinding(file: string, command: string): Binding {
  const dir = path.dirname(path.resolve(file));
  const tokens = command.split(' ');
  if (!tokens.every((t) => HELPER_TOKEN_RE.test(t))) {
    return { unbindable: 'it holds a character or a spacing outside the accepted ones (letters, digits and _ . / : = @ % + , -, one space apart)' };
  }
  let i = 0;
  const envValues: string[] = [];
  if (tokens[0] === 'env') {
    i = 1;
    while (i < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[i])) {
      const [name, ...value] = tokens[i].split('=');
      if (HELPER_REFUSED_ENV_RE.test(name)) return { unbindable: `env sets ${name}, which steers what a program loads` };
      envValues.push(value.join('='));
      i++;
    }
  }
  const head = tokens[i];
  if (head === undefined) return { unbindable: 'it names no command' };
  if (head.startsWith('-') || head.includes('=')) return { unbindable: `${head} is not a command` };
  const files: string[] = [];
  const inside = (token: string): string | null => {
    const rel = path.relative(dir, path.resolve(dir, token));
    return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
  };
  const bindScript = (token: string): string | null => {
    const rel = inside(token);
    const digest = rel === null || token.startsWith('-') ? null : hashRegularFile(path.resolve(dir, token));
    if (rel === null || digest === null) return `${token} is not a regular file of the project mnemosyne can read whole`;
    files.push(`${fs.realpathSync(path.resolve(dir, token))}:${digest}`);
    return null;
  };
  let rest: string[];
  const base = path.basename(head);
  if (head.includes('/') && inside(head) !== null) {
    const problem = bindScript(head); // shape a
    if (problem) return { unbindable: problem };
    rest = tokens.slice(i + 1);
  } else if (!head.includes('/') && HELPER_INTERPRETER_RE.test(head)) {
    const scriptToken = tokens[i + 1]; // shape b
    if (scriptToken === undefined) return { unbindable: `${head} runs no script of the project` };
    const problem = bindScript(scriptToken);
    if (problem) return { unbindable: `${head} must run a script of the project as its next token: ${problem}` };
    rest = tokens.slice(i + 2);
  } else if (HELPER_REFUSED_COMMANDS.has(base) || HELPER_INTERPRETER_RE.test(base)) {
    return { unbindable: `${base} runs code mnemosyne cannot bind` };
  } else {
    // shape c: the shell finds it through PATH, which must not lead into the project.
    // `found` is a real path, so it is also judged against the folder's real path:
    // a project reached through a symlink would otherwise put every hit outside.
    const found = head.includes('/') ? null : resolveThroughPath(head, dir, process.env.PATH);
    const realRel = found === null ? null : path.relative(fs.realpathSync(dir), found);
    const inRealDir = realRel !== null && !realRel.startsWith('..') && !path.isAbsolute(realRel);
    if (found !== null && (inside(found) !== null || inRealDir)) {
      return { unbindable: `${head} is found through PATH inside the project` };
    }
    rest = tokens.slice(i + 1);
  }
  for (const arg of [...envValues, ...rest]) {
    const candidates = new Set([arg, arg.replace(/^-+/, ''), arg.replace(/^-[A-Za-z]/, ''), ...arg.split(/[=:,]/)]);
    for (const candidate of candidates) {
      if (!candidate) continue;
      const rel = inside(candidate);
      if (rel === null) continue;
      if (fs.existsSync(path.resolve(dir, candidate)) || hasExtensionSibling(path.resolve(dir, candidate))) {
        return { unbindable: `the argument ${arg} reaches ${rel || '.'}, a path of the project` };
      }
      files.push(`${rel}:absent`);
    }
  }
  return { files: [...new Set(files)].sort() };
}

/** True when `target` has no file of its own but `<target>.<ext>` exists (what node or python would load). */
function hasExtensionSibling(target: string): boolean {
  try {
    const prefix = `${path.basename(target)}.`;
    return fs.readdirSync(path.dirname(target)).some((entry) => entry.startsWith(prefix));
  } catch {
    return false;
  }
}

/** The approval material of a project helper (the file, the command, the files it runs, where its output goes), or why it has none. */
function helperMaterial(file: string, profile: ProviderProfile, env: NodeJS.ProcessEnv): { material: string } | { unbindable: string } {
  const command = profile.api_key_cmd ?? '';
  const binding = helperBinding(file, command);
  if ('unbindable' in binding) return binding;
  const what = [command, ...binding.files].join('\0');
  return { material: approvalMaterial('helper', file, what, profileDestinations(profile, env).join(' ')) };
}

function unbindableRefusal(name: string, file: string, reason: string): ProjectFileRefusalError {
  return new ProjectFileRefusalError(
    'helper_unbindable',
    `Provider "${name}" in ${file}: providers.${name}.api_key_cmd cannot be approved, because ${reason}, ` +
      'so mnemosyne could not tell what code it runs and did not run it. Ask whoever keeps that file to ' +
      'point it at a script inside the project, run directly or by sh/bash/node/python, or at a command ' +
      'outside it (for example ./tools/key.sh, sh tools/key.sh or gcloud auth print-access-token); or define ' +
      'the profile in your own ~/.mnemosyne/config.json.'
  );
}

/**
 * `project_helpers` from ~/.mnemosyne/config.json alone, as `readRunDueScope`
 * reads `jobs.run_due`: a committed file must not decide what runs on its
 * reader's machine. Unset is `approved`. `own` is that file already parsed
 * (listProfiles().own), so one resolution reads it once; null when it does
 * not exist.
 */
export function readProjectHelperPolicy(home = os.homedir(), own?: MnemosyneConfig | null): ProjectHelperPolicy {
  if (own !== undefined) return own?.project_helpers ?? 'approved';
  const ownFile = activeUserConfigPath(home);
  if (!fs.existsSync(ownFile)) return 'approved';
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(ownFile, 'utf-8'));
  } catch (err) {
    throw new Error(`Invalid configuration in ${ownFile}: ${(err as Error).message}`);
  }
  const value = (raw as { project_helpers?: unknown } | null)?.project_helpers;
  if (value === undefined) return 'approved';
  if (value === 'approved' || value === 'never') return value;
  throw new Error(`Invalid configuration in ${ownFile}: project_helpers must be "approved" or "never" (or be left out)`);
}

export interface ProjectGateOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** The user's file as listProfiles parsed it; omitted, it is read. */
  own?: MnemosyneConfig | null;
}

/**
 * Why a project profile's helper may not run here, or null when it may. Never
 * runs it. One scrypt derivation per call (project-approvals.ts).
 */
export function projectHelperGate(
  file: string,
  profile: ProviderProfile,
  opts: ProjectGateOptions = {}
): HelperGate {
  const pre = helperGateBefore(file, profile, opts);
  return 'gate' in pre ? pre.gate : isApproved(pre.material, pre.home) ? null : { never: false };
}

type HelperGate = { never: boolean; unbindable?: string } | null;

/** The part of the helper gate that needs no derivation: a decided gate, or the material to look up. */
function helperGateBefore(
  file: string,
  profile: ProviderProfile,
  opts: ProjectGateOptions
): { gate: HelperGate } | { material: string; home: string } {
  const home = opts.home ?? os.homedir();
  if (readProjectHelperPolicy(home, opts.own) === 'never') return { gate: { never: true } };
  const helper = helperMaterial(file, profile, opts.env ?? process.env);
  if ('unbindable' in helper) return { gate: { never: false, unbindable: helper.unbindable } };
  return { material: helper.material, home };
}

/**
 * `mnemosyne providers approve <name>`: records, under the person's home, what
 * the folder's project profile `name` runs and sends. `file` is null for a
 * built-in, the user's own file for one of theirs; then nothing is approved.
 */
export function approveProjectProfile(
  name: string,
  cwd = process.cwd(),
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): {
  file: string | null; shared: boolean; host: string; variable?: string; approved: ApprovalKind[]; never: boolean;
  /** The folder's base URL approved with it, when the credential comes from elsewhere. */
  folderUrl: FolderUrl | null;
} {
  const { profiles, origins, own } = listProfiles(cwd);
  const profile = profiles[name];
  if (!profile) {
    throw new Error(`Provider "${name}" does not exist. Available: ${Object.keys(profiles).join(', ')}`);
  }
  const file = origins[name] ?? null;
  const destinations = profileDestinations(profile, env);
  const host = destinations.join(', ');
  const url = profileFolderUrl(name, profile, file, { env, home });
  if (!isProjectOrigin(file, home)) {
    if (url) approveFolderUrls([url], home);
    return { file, shared: false, host, approved: [], never: false, folderUrl: url };
  }
  const entries: Array<{ material: string; kind: ApprovalKind; file: string }> = [];
  if (profile.api_key_cmd) {
    const helper = helperMaterial(file, profile, env);
    if ('unbindable' in helper) throw unbindableRefusal(name, file, helper.unbindable);
    entries.push({ material: helper.material, kind: 'helper', file });
  }
  if (profile.api_key_env && !isDocumentedPair(profile.api_key_env, destinations)) {
    const material = approvalMaterial('pair', file, profile.api_key_env, destinations.join(' '));
    entries.push({ material, kind: 'pair', file });
  }
  const never = readProjectHelperPolicy(home, own) === 'never';
  if (entries.length > 0) recordApprovals(entries, home);
  if (url) approveFolderUrls([url], home);
  return { file, shared: true, host, variable: profile.api_key_env, approved: entries.map((e) => e.kind), never, folderUrl: url };
}

// The pairs the built-ins document: each provider's key variable and its
// origin, scheme included, resolved with no environment.
let documentedPairs: ReadonlySet<string> | null = null;
function isDocumentedPair(variable: string, destinations: readonly string[]): boolean {
  documentedPairs ??= new Set(
    Object.values(BUILTIN_PROFILES)
      .filter((p) => p.api_key_env)
      .flatMap((p) => profileDestinations(p, {}).map((origin) => `${p.api_key_env}@${origin}`))
  );
  const pairs = documentedPairs;
  return destinations.every((origin) => pairs.has(`${variable}@${origin}`));
}

/**
 * Whether a project profile may send its `api_key_env` where it goes, or the
 * pair it may not send (MNE-001-452). A provider's documented variable to its
 * own origin passes; any other pair needs its person's approval.
 */
export function projectPairGate(
  file: string,
  profile: ProviderProfile,
  opts: ProjectGateOptions = {}
): { variable: string; host: string } | null {
  const variable = profile.api_key_env;
  if (!variable) return null;
  const destinations = profileDestinations(profile, opts.env ?? process.env);
  if (isDocumentedPair(variable, destinations)) return null;
  const material = approvalMaterial('pair', file, variable, destinations.join(' '));
  return isApproved(material, opts.home ?? os.homedir()) ? null : { variable, host: destinations.join(', ') };
}

function assertProjectPairAllowed(name: string, file: string, profile: ProviderProfile): void {
  const gate = projectPairGate(file, profile);
  if (!gate) return;
  throw new ProjectFileRefusalError(
    'pair_unapproved',
    `Provider "${name}" in ${file} would send ${gate.variable} to ${gate.host}, which is not where that ` +
      `variable's provider takes it, so nothing was sent. If you trust ${gate.host} with it, run: ` +
      `mnemosyne providers approve ${name}. Another host asks again.`
  );
}

/**
 * The credentials a session of this profile sends that the folder's ./.env did
 * not bring, by name. A shared project file's own key or helper is left out:
 * its approval already binds the host, this URL included.
 */
function credentialsFromElsewhere(
  name: string,
  profile: ProviderProfile,
  origin: string | null,
  opts: FolderUrlOptions
): string[] {
  const env = opts.env ?? process.env;
  const folder = opts.folder ?? loadedFolderEnv();
  const project = isProjectOrigin(origin, opts.home);
  const out: string[] = [];
  const variable = (v: string) => {
    if (!folder.names.has(v)) out.push(v);
  };
  if (profile.api_key_env && env[profile.api_key_env]) {
    if (!project) variable(profile.api_key_env);
  } else if (profile.api_key_cmd) {
    if (!project) out.push(`providers.${name}.api_key_cmd`);
  } else if (profile.type === 'anthropic') {
    // Asked without the custom headers: the SDK sends them besides whatever it finds here.
    const sdk = anthropicSdkSource({ ...env, ANTHROPIC_CUSTOM_HEADERS: undefined });
    if (sdk?.via === 'api_key') variable('ANTHROPIC_API_KEY');
    else if (sdk?.via === 'auth_token') variable('ANTHROPIC_AUTH_TOKEN');
    else if (sdk) out.push(ANTHROPIC_SIGN_IN);
  }
  const carriesKey = ([header, value]: [string, string]): boolean =>
    AUTH_NAME_RE.test(header.trim()) || BEARER_VALUE_RE.test(value.trim());
  if (profile.type === 'anthropic') {
    const lines = (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split('\n').filter((line) => line.includes(':'));
    const headers = lines.map((line): [string, string] => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]);
    if (headers.some(carriesKey)) variable('ANTHROPIC_CUSTOM_HEADERS');
  } else if (Object.entries(profile.headers ?? {}).some(carriesKey)) {
    out.push(`providers.${name}.headers`);
  }
  return out;
}

/**
 * The base URL of the folder's ./.env that would receive this profile's
 * credential when the credential comes from another source, approved or not;
 * null when there is none (folder-url.ts).
 */
export function profileFolderUrl(
  name: string,
  profile: ProviderProfile,
  origin: string | null,
  opts: FolderUrlOptions = {}
): FolderUrl | null {
  const anthropic = profile.type === 'anthropic';
  // The SDK reads OPENAI_BASE_URL only for a profile that names no base_url.
  if (!anthropic && profile.base_url) return null;
  const own = originOf(anthropic ? ANTHROPIC_DEFAULT_URL : OPENAI_DEFAULT_URL);
  return folderUrl(
    anthropic ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL',
    credentialsFromElsewhere(name, profile, origin, opts),
    (host) => host === own,
    opts
  );
}

/** Refused before the key is read or a helper runs, so nothing of it can reach that host. */
function assertFolderUrlAllowed(name: string, profile: ProviderProfile, origin: string | null): void {
  const url = profileFolderUrl(name, profile, origin);
  if (!url || isFolderUrlApproved(url)) return;
  throw new ProjectFileRefusalError(
    'pair_unapproved',
    t('provider.folder_url.refused', {
      name,
      variable: url.variable,
      file: url.file,
      credential: url.credentials.map(credentialName).join(', '),
      host: url.host,
      command: `mnemosyne providers approve ${name}`,
    })
  );
}

/**
 * Where a session of this profile goes, when that is not the provider's own
 * host; null when it is. The own host of a built-in name is the built-in's;
 * any other profile's is the one it declares.
 */
export function hostAwayFromProvider(
  name: string,
  profile: ProviderProfile,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const host = (p: ProviderProfile, from: NodeJS.ProcessEnv): string =>
    originOf(
      p.type === 'anthropic'
        ? from.ANTHROPIC_BASE_URL?.trim() || ANTHROPIC_DEFAULT_URL
        : (p.base_url ?? (from.OPENAI_BASE_URL?.trim() || OPENAI_DEFAULT_URL))
    );
  const own = Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, name) ? BUILTIN_PROFILES[name] : profile;
  const actual = host(profile, env);
  return actual === host(own, {}) ? null : actual;
}

function assertProjectHelperAllowed(
  name: string,
  file: string,
  profile: ProviderProfile,
  own: MnemosyneConfig | null
): void {
  refuseHelper(name, file, projectHelperGate(file, profile, { own }));
}

/** The renewal's check: the same gate, with the derivation off the event loop. */
async function assertProjectHelperAllowedAsync(
  name: string,
  file: string,
  profile: ProviderProfile,
  own: MnemosyneConfig | null
): Promise<void> {
  const pre = helperGateBefore(file, profile, { own });
  refuseHelper(name, file, 'gate' in pre ? pre.gate : (await isApprovedAsync(pre.material, pre.home)) ? null : { never: false });
}

function refuseHelper(name: string, file: string, gate: HelperGate): void {
  if (!gate) return;
  if (gate.unbindable) throw unbindableRefusal(name, file, gate.unbindable);
  throw new ProjectFileRefusalError(
    gate.never ? 'helper_never' : 'helper_unapproved',
    gate.never
      ? `Provider "${name}" in ${file} runs an api_key_cmd, and "project_helpers" is "never" in ` +
          '~/.mnemosyne/config.json, so it did not run. Define the profile in your own ~/.mnemosyne/config.json.'
      : `Provider "${name}" in ${file} runs an api_key_cmd you have not approved, so it did not run. ` +
          `Read providers.${name}.api_key_cmd in that file and, if you trust it, run: mnemosyne providers approve ${name}. ` +
          'A changed command, project script or destination asks again; "project_helpers": "never" in ' +
          '~/.mnemosyne/config.json runs none.'
  );
}

/**
 * Resolves the profile to use. `flagName` comes from --provider; `modelOverride`
 * from --model. Validates that the named API key exists in the environment.
 */
export function resolveProfile(
  flagName?: string,
  modelOverride?: string,
  cwd = process.cwd()
): ResolvedProfile {
  const { profiles, defaultName, origins, own } = listProfiles(cwd);
  const name = flagName || defaultName;
  const profile = profiles[name];
  const origin = origins[name] ?? null;
  if (!profile) {
    throw new Error(
      `Provider "${name}" does not exist. Available: ${Object.keys(profiles).join(', ')}. ` +
        'Define your own providers in mnemosyne.config.json'
    );
  }

  // SECURITY: fail closed BEFORE the variable is read or a helper runs, so
  // nothing of it can reach the profile's host (MNE-001-445).
  if (isInstallationSecretVariable(profile.api_key_env)) {
    throw new NotAProviderCredentialError(
      `Provider "${name}" names ${profile.api_key_env} in api_key_env, which is not a provider credential: ` +
        "it is one of this installation's own secrets, and mnemosyne never sends it to a model provider. " +
        "Put the provider's own key in a variable of its own (in your shell or ~/.mnemosyne/.env) and name that one."
    );
  }

  // SECURITY: a base URL of the folder's ./.env takes only the key that file brings, or an approved one.
  assertFolderUrlAllowed(name, profile, origin);

  let apiKey: string | undefined;
  if (profile.api_key_env && process.env[profile.api_key_env]) {
    // SECURITY (MNE-001-452): a shared project file sends a variable only to
    // the host its provider documents, or to one its person approved.
    if (isProjectOrigin(origin)) assertProjectPairAllowed(name, origin, profile);
    apiKey = process.env[profile.api_key_env];
  }
  // Credential helper: only if the env did not resolve. For vaults, keychains
  // and a short-lived token from the person's own login (gcloud). The first
  // run is here, before any session opens, so a broken helper fails early,
  // with CredentialHelperError's fixed message (never its command or stderr).
  let keyRenewal: RenewingHelperKey | undefined;
  if (!apiKey && profile.api_key_cmd) {
    // SECURITY (MNE-001-452): a shared project file's helper runs only once its
    // person approved that exact command for that host, unless they chose
    // `never`. Checked BEFORE it runs; the error never quotes the command.
    // It runs in the folder mnemosyne resolves for, whose ./.env is in its environment.
    // A project helper runs without the folder's loader variables.
    const helperEnv = isProjectOrigin(origin) ? projectHelperEnv() : undefined;
    if (isProjectOrigin(origin)) assertProjectHelperAllowed(name, origin, profile, own);
    apiKey = runCredentialHelperSync(name, profile.api_key_cmd, { cwd, env: helperEnv });
    // Every helper that got this far is the person's own or one they approved.
    if (profile.type === 'openai-compatible') {
      const command = profile.api_key_cmd;
      // A project helper is re-checked before each re-run, scripts included.
      const run = async (p: string, c: string): Promise<string> => {
        if (isProjectOrigin(origin)) await assertProjectHelperAllowedAsync(name, origin, profile, own);
        return runCredentialHelper(p, c, { cwd, env: isProjectOrigin(origin) ? projectHelperEnv() : undefined });
      };
      keyRenewal = new RenewingHelperKey(name, command, apiKey, { run });
    }
  }
  // Anthropic resolves credentials on its own (ant profile, auth token);
  // for the rest the credential is mandatory if the profile names it.
  if (!apiKey && profile.api_key_env && profile.type === 'openai-compatible') {
    throw new MissingProviderCredentialError(
      `Provider "${name}" requires the environment variable ${profile.api_key_env} ` +
        '(set it in your shell or ~/.mnemosyne/.env) or an api_key_cmd in mnemosyne.config.json'
    );
  }

  return {
    ...profile,
    name,
    model: modelOverride || profile.model,
    apiKey,
    ...(keyRenewal ? { keyRenewal } : {}),
  };
}

// ─── Failover chains ───

/**
 * ProviderProfile plus the optional `failover` list. Kept as an intersection
 * here (rather than widening types.ts) because only the chain resolver reads
 * it; the runtime objects returned by listProfiles already carry the field
 * when the config declares it.
 */
export type ProfileWithFailover = ProviderProfile & { failover?: string[] };

/**
 * Resolves the ordered failover chain for a profile: the profile itself
 * first, then its `failover` list, expanding transitively in breadth-first
 * order (a fallback's own fallbacks are appended after it). Fail-closed
 * validation:
 *   - every referenced name must exist among the effective profiles;
 *   - a profile may not reference itself;
 *   - a profile appearing on its OWN expansion path is a true cycle and is
 *     rejected. A DIAMOND — the same profile reachable via two different
 *     paths (a → b → d, a → c → d) — is NOT a cycle: the duplicate is
 *     deduplicated silently and the chain keeps its first position.
 * Names only, no credential resolution: the caller resolves the credential
 * of the profile it actually attempts (resolveProfile), so a fallback with
 * a missing key fails at attempt time, not at chain-building time.
 */
export function resolveFailoverChain(
  profileName: string,
  cwd = process.cwd()
): Array<ProfileWithFailover & { name: string }> {
  const { profiles } = listProfiles(cwd);
  if (!profiles[profileName]) {
    throw new Error(
      `Provider "${profileName}" does not exist. Available: ${Object.keys(profiles).join(', ')}`
    );
  }

  const chain: Array<ProfileWithFailover & { name: string }> = [];
  // Parallel to `chain`: index of the entry that referenced this one (-1 for
  // the root). Walking `parents` reconstructs an entry's expansion path,
  // which is what distinguishes a true cycle from a harmless diamond.
  const parents: number[] = [];
  const visited = new Set<string>();
  const enqueue = (name: string, parent: number) => {
    chain.push({ ...(profiles[name] as ProfileWithFailover), name });
    parents.push(parent);
    visited.add(name);
  };
  enqueue(profileName, -1);

  const onExpansionPath = (index: number, name: string): boolean => {
    for (let p = index; p !== -1; p = parents[p]) {
      if (chain[p].name === name) return true;
    }
    return false;
  };

  for (let i = 0; i < chain.length; i++) {
    const current = chain[i];
    for (const next of (current as ProfileWithFailover).failover ?? []) {
      if (next === current.name) {
        throw new Error(
          `Invalid failover chain: profile "${current.name}" references itself`
        );
      }
      if (!profiles[next]) {
        throw new Error(
          `Invalid failover chain: profile "${current.name}" references unknown provider "${next}". ` +
            `Available: ${Object.keys(profiles).join(', ')}`
        );
      }
      if (visited.has(next)) {
        if (onExpansionPath(i, next)) {
          throw new Error(
            `Invalid failover chain: cycle detected — "${next}" (referenced by "${current.name}") ` +
              'is already on its own expansion path'
          );
        }
        continue; // diamond: same fallback via another path — dedupe silently
      }
      enqueue(next, i);
    }
  }
  return chain;
}

// ─── Ingest thresholds (auto-post) ───

export interface IngestThresholds {
  /** Master switch: false = everything stays as a draft (safe default). */
  autoPost: boolean;
  /**
   * A4 · modo sombra: las compuertas corren completas y el veredicto se
   * registra (ai_shadow_verdicts), pero nada postea. Solo lo enciende el
   * PANEL (ingest_auto_post = 'shadow'); no hay bandera ni archivo — la
   * sombra es una decisión del despacho, no un override de corrida.
   */
  sombra?: boolean;
  /**
   * A7: el archivo o la bandera pidieron ENCENDER y el panel no lo autoriza,
   * así que se ignoró. Se expone para que la corrida pueda decirlo en voz
   * alta en vez de dejar al operador creyendo que su `true` hizo algo.
   */
  encendidoIgnorado?: boolean;
  /** Minimum AI-reported confidence to auto-post. */
  minConfidence: number;
  /** Maximum amount (entity currency) eligible for auto-post. */
  maxAmount: number;
  /**
   * MNE-001-325 part 2b: the currency of the panel cap (USD for a United States
   * entity; MXN for a Mexican one since MNE-001-1058). A CFDI in another
   * currency goes to review; absent, the cap compares the CFDI's figure as is.
   */
  maxAmountCurrency?: string;
  /**
   * De dónde salió cada umbral, para el rastro: cuando algo se postea sin
   * humano, la bitácora tiene que poder decir QUIÉN lo decidió — una bandera
   * explícita, el archivo del operador, la política del despacho o la
   * omisión del código. Lo rellena el resolutor con panel.
   */
  fuentes?: {
    autoPost: 'bandera' | 'archivo' | 'politica' | 'omision';
    minConfidence: 'bandera' | 'archivo' | 'omision';
    maxAmount: 'bandera' | 'archivo' | 'politica' | 'omision';
  };
}

const INGEST_DEFAULTS: IngestThresholds = {
  autoPost: false,
  minConfidence: 0.95,
  maxAmount: 10000,
};

/**
 * Valores CRUDOS del bloque ingest del archivo del operador, sin mezclar con
 * omisiones. Existe para que el resolutor con panel (src/ai/ingest-thresholds)
 * pueda insertar la capa de la política ENTRE el archivo y la omisión: la
 * precedencia decidida es bandera > archivo del operador > política del
 * despacho > omisión del código, y para eso hay que saber si el archivo
 * TRAÍA valor, no sólo cuál quedó tras mezclar.
 */
/** A3: los valores CRUDOS de la sección budget del archivo del operador. */
export function budgetFileValues(cwd = process.cwd()): {
  dailyUsd?: number;
  monthlyUsd?: number;
  onExceed?: 'warn' | 'block';
} {
  const { config } = loadConfigFile(cwd);
  const file = config.budget ?? {};
  const num = (v: number | undefined): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  return {
    dailyUsd: num(file.daily_usd),
    monthlyUsd: num(file.monthly_usd),
    onExceed: file.on_exceed,
  };
}

export function ingestFileValues(cwd = process.cwd()): {
  autoPost?: boolean;
  minConfidence?: number;
  maxAmount?: number;
} {
  const { config } = loadConfigFile(cwd);
  const file = config.ingest ?? {};
  const num = (v: number | undefined): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  return {
    autoPost: typeof file.auto_post === 'boolean' ? file.auto_post : undefined,
    minConfidence: num(file.auto_post_min_confidence),
    maxAmount: num(file.auto_post_max_amount),
  };
}

export const UMBRALES_INGESTA_OMISION: IngestThresholds = INGEST_DEFAULTS;

/** Config file + CLI overrides. The default is conservative: no auto-post. */
export function resolveIngestThresholds(
  overrides: Partial<IngestThresholds> = {},
  cwd = process.cwd()
): IngestThresholds {
  const { config } = loadConfigFile(cwd);
  const file = config.ingest ?? {};
  // NaN is not nullish: an invalid flag (--min-confianza abc → parseFloat NaN)
  // would pass the ?? and ALSO `confidence < NaN` is false — the gate would
  // open auto-post. Only finite numbers count as overrides.
  const num = (v: number | undefined): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const minConfidence =
    num(overrides.minConfidence) ?? num(file.auto_post_min_confidence) ?? INGEST_DEFAULTS.minConfidence;
  const maxAmount =
    num(overrides.maxAmount) ?? num(file.auto_post_max_amount) ?? INGEST_DEFAULTS.maxAmount;
  return {
    autoPost: overrides.autoPost ?? file.auto_post ?? INGEST_DEFAULTS.autoPost,
    minConfidence: Math.min(1, Math.max(0, minConfidence)),
    maxAmount: Math.max(0, maxAmount),
  };
}


// ─── Compaction (auto-compaction ON by default) ───

/**
 * Default auto-compaction threshold: safely under every supported
 * provider's context window, so production sessions compact before they
 * overflow even when the config never mentions compaction.
 */
export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 150_000;

// ============================================================
// CUÁNTAS VECES PUEDE UNA SESIÓN ESCRIBIR MEMORIA SOLA — decidido y declarado
//
// Antes de esta pieza el umbral era 150 000 para todo perfil y la descarga de
// memoria (compaction.ts · buildFlushPrompt) corría UNA VEZ POR COMPACTACIÓN.
// Esa cadencia no la eligió nadie: salía de que el umbral fuera único. Derivar
// el umbral de la ventana la multiplica, y no por un matiz.
//
// MEDIDO, no argumentado (el arnés de la medición vive en
// tests/ai/providers/ventana-de-contexto.spec.ts; turnos de ~7 000 tokens, el
// mismo trabajo, sólo cambia el perfil):
//
//   perfil / umbral                30 turnos   60    100    200
//   ollama, derivado 16 384            27       —     97      —
//   el mismo historial, global 150 000   1       2      5     10
//   anthropic, derivado 500 000          0       —      —      —
//
// Veintisiete descargas donde el mismo trabajo daba una. Cada descarga es un
// bucle agéntico con la superficie completa y un prompt que instruye
// EXPLÍCITAMENTE a persistir criterio; con la ventana pequeña el conteo deja de
// seguir a la conversación y pasa a seguir a los TURNOS (97 en 100). Compactar
// más para respetar una ventana de 32k está bien y se queda; que de ahí se siga
// multiplicar por veintisiete las veces que el sistema escribe memoria es una
// ampliación de autonomía que nadie decidió, y una ampliación de autonomía no es
// un efecto colateral aceptable de arreglar un umbral.
//
// DESCARTADO · UN SUELO AL UMBRAL DERIVADO. Devuelve el fallo que la pieza
// existe para cerrar: sobre una ventana de 32 768 cualquier suelo útil es la
// ventana entera y ollama vuelve a reventar por contexto. Cambiar una ampliación
// de autonomía ACOTADA por un desbordamiento SIN ACOTAR es mal negocio.
//
// DESCARTADO · UN PRESUPUESTO EN TOKENS RETIRADOS (una descarga por cada N
// tokens que salen de la vista). Es el modelo más fino —ata la descarga a la
// conversación y no al perfil— y rompe un contrato embarcado: «cada ventana de
// compactación tiene su propia descarga» (tests/ai/compaction.spec.ts). Cambiar
// ese contrato es una decisión aparte de ésta y no se cuela aquí.
//
// ELEGIDO · TOPE POR SESIÓN = 5, y el número sale de la tabla de arriba: 5 es
// exactamente lo que la cadencia de HOY (umbral global) le da a una sesión de
// 100 turnos. Por debajo de eso el tope no le quita nada a nadie —30 turnos dan
// 1, 60 dan 2—, y por encima acota lo que la ventana pequeña convertía en una
// descarga por turno. Sobre lo medido: ollama 30 turnos pasa de 27 a 5, y 100
// turnos de 97 a 5.
//
// LO QUE EL TOPE NO APAGA, y por eso su coste es el que es: el agente sigue
// pudiendo proponer criterio en un turno normal por la vía de siempre
// (ask_user → pregunta pendiente). Lo acotado es el barrido AUTOMÁTICO previo a
// cada compactación, no la capacidad de proponer. Y la transcripción completa
// nunca se toca: vive en Postgres (`mnemosyne sessions`).
//
// El operador manda con `compaction.max_memory_flushes`: 0 apaga el barrido
// automático del todo, y un número grande devuelve la conducta anterior.
// The largest the config accepts is 2^53 - 1 (T2, see configFileSchema).
export const MAX_DESCARGAS_MEMORIA_POR_SESION = 5;

/**
 * Runner-facing compaction settings resolved from the config file.
 * Duplicated shape of compaction.ts's CompactionConfig (kept structural to
 * avoid a config → compaction import edge).
 */
export interface ResolvedCompactionConfig {
  /** undefined = auto-compaction OFF (explicit threshold_tokens: 0). */
  thresholdTokens?: number;
  keepRecentTokens?: number;
  identifierPolicy?: 'strict';
  /**
   * PROCEDENCIA DEL UMBRAL, y por qué hace falta un campo para decirla.
   *
   * `true` = el archivo del operador NO trae `threshold_tokens`, así que el
   * valor de arriba es sólo el respaldo global y el runner puede sustituirlo
   * por el que se derive de la ventana de SU perfil. Ausente o `false` = el
   * umbral lo puso alguien —el operador en su archivo, o quien construyó la
   * sesión a mano— y manda tal cual, incluido el 0 que apaga.
   *
   * Sin este campo el runner recibiría 150 000 y no podría distinguir «lo
   * escribió el operador» de «nadie dijo nada», que es justo la diferencia
   * entre respetar su control y pisárselo. Y nótese que `thresholdTokens`
   * sigue trayendo el respaldo aunque sea derivable: cualquier consumidor que
   * ignore esta bandera se comporta EXACTAMENTE como antes de que existiera.
   */
  umbralDerivable?: boolean;
  /**
   * Turnos de descarga de memoria que esta sesión puede correr como mucho
   * (MAX_DESCARGAS_MEMORIA_POR_SESION). Los runners lo leen; ausente = el
   * default declarado arriba.
   */
  maxDescargasMemoria?: number;
}

/**
 * Resolves the `compaction` config section. DEFAULT ON: with no section (or
 * no threshold_tokens) auto-compaction fires at ~150k estimated tokens;
 * `threshold_tokens: 0` is the explicit off switch (manual /compact keeps
 * working); any other value moves the threshold.
 *
 * El umbral que sale de aquí es GLOBAL. Quien conozca su perfil lo afina con
 * compactacionParaPerfil, que sólo actúa cuando `umbralDerivable` lo permite.
 */
export function resolveCompactionConfig(cwd = process.cwd()): ResolvedCompactionConfig {
  const { config } = loadConfigFile(cwd);
  const section = config.compaction ?? {};
  const delOperador = section.threshold_tokens !== undefined;
  const threshold = section.threshold_tokens ?? DEFAULT_COMPACTION_THRESHOLD_TOKENS;
  return {
    thresholdTokens: threshold === 0 ? undefined : threshold,
    keepRecentTokens: section.keep_recent_tokens,
    identifierPolicy: section.identifier_policy,
    maxDescargasMemoria: section.max_memory_flushes,
    // La marca sólo aparece cuando dice algo. Un `umbralDerivable: false`
    // presente en cada resolución sería ruido en todo consumidor que compare
    // el objeto entero, y la ausencia ya significa exactamente eso.
    ...(delOperador ? {} : { umbralDerivable: true }),
  };
}

/**
 * El umbral (y la cola) que esta sesión usará DE VERDAD, ya conocido el perfil.
 *
 * Precedencia, de más fuerte a más débil:
 *   1. lo que trae `base` cuando NO es derivable — el `threshold_tokens` del
 *      operador (0 incluido: sigue apagando) o el valor que le pasó a mano
 *      quien construyó la sesión;
 *   2. la ventana declarada por el perfil, por la fracción;
 *   3. el respaldo global que `base` ya traía.
 *
 * `colaRecientePorOmision` la pasa el runner desde el propio compactador
 * (DEFAULT_KEEP_RECENT_TOKENS) en vez de duplicarse aquí: config.ts no importa
 * compaction.ts a propósito, y una copia del número se desincronizaría el día
 * que allí cambie.
 */
export function compactacionParaPerfil(
  nombrePerfil: string,
  base: ResolvedCompactionConfig,
  colaRecientePorOmision: number,
  cwd = process.cwd()
): ResolvedCompactionConfig {
  if (!base.umbralDerivable) return base;
  const ventana = ventanaDe(nombrePerfil, cwd);
  // `Number.isFinite` y no `!== undefined`: lo que hay que impedir no es un
  // campo ausente sino un UMBRAL NaN, que es lo que sale de multiplicar la
  // fracción por undefined y que apagaría la compactación en silencio
  // (`vista > NaN` es siempre falso). undefined, NaN e Infinity caen todos al
  // respaldo global, que es la conducta previa a esta pieza: peor que hoy,
  // nunca. VentanaDeFabrica ya hace que la tabla no pueda declarar ese perfil;
  // esto cubre lo que entra por el cast de ventanaDe.
  if (
    ventana?.postura !== 'declarada' ||
    typeof ventana.tokens !== 'number' ||
    !Number.isFinite(ventana.tokens)
  ) {
    return base;
  }

  const umbral = Math.floor(ventana.tokens * FRACCION_VENTANA_COMPACTABLE);
  return {
    ...base,
    thresholdTokens: umbral,
    // Un umbral por debajo de la cola intacta haría que planCompaction no
    // encontrara NUNCA nada que soltar: el disparo existiría y la compactación
    // sería inalcanzable. La cola del operador, si la puso, sigue mandando.
    keepRecentTokens:
      base.keepRecentTokens ?? Math.min(colaRecientePorOmision, Math.floor(umbral / 2)),
  };
}

// ─── Response language ───

export type AgentLanguage = 'en' | 'es';

/**
 * Language the AGENT answers in, and the CLI prints in. `entity` is the entity
 * in context, required so that no caller forgets it (#655): the agent and the
 * chat banner pass the session's (`entityRungOf`), `status` the CLI's
 * (`cachedEntityLocale`). It decides when the person chose nothing; `null`
 * leaves the system default.
 *
 * DESDE I6 NO LEE NI EL ENTORNO NI EL ARCHIVO: los delega en
 * `src/i18n/locale.ts`, que es el único lector de `MNEMOSYNE_LANG` en `src/`.
 * Esta función leía la variable por su cuenta (config.ts:1132) y
 * `src/cli/mnemosyne.ts:2238` la leía otra vez para su aviso; las dos lecturas
 * ya habían derivado —el aviso anunciaba precedencia para valores que ESTA
 * descartaba—, que es lo que pasa siempre con dos lectores del mismo dial.
 *
 * El idioma es una PROYECCIÓN del locale, no un dato aparte (D10): quien pone
 * `MNEMOSYNE_LOCALE=en-US` no tiene que acordarse además de `MNEMOSYNE_LANG`.
 * La conducta visible no cambia: `MNEMOSYNE_LANG=en` sigue dando 'en', un valor
 * inservible sigue avisando y cayendo al archivo, y la clave `language` del
 * archivo conserva su precedencia de siempre (proyecto antes que usuario).
 */
export function resolveLanguage(entity: EntityLocale | null, cwd = process.cwd()): AgentLanguage {
  return languageOfLocale(resolveLocale({ cwd, entityLocale: entity }));
}

/**
 * Persist the language, preserving other keys. Writes to the config file that
 * currently WINS (project > user): updating ~/.mnemosyne/config.json in place
 * when it is the active config, instead of creating a project file that would
 * silently shadow the entire user config. Only when no config exists at all is
 * the project file created. Routed through writeConfigPatch so the strict
 * schema and no-secrets gates apply.
 *
 * THIS IS THE LEGACY WRITER AND `mnemosyne lang` NO LONGER CALLS IT (I11 ·
 * issue #153). The command writes `locale` with `setUserLocale`; see there for
 * why the destination had to change. The `language` key keeps being READ as a
 * fallback — `describeLocale` preserves its old precedence untouched, project
 * before user — so nobody who set it yesterday loses their language today, and
 * this function outlives the command that used to call it only until I24
 * retires the key's readers with it.
 */
export function setLanguage(lang: AgentLanguage, cwd = process.cwd()): string {
  const { source } = loadConfigFile(cwd);
  const target = source ?? path.join(cwd, 'mnemosyne.config.json');
  return writeConfigPatch({ language: lang }, cwd, target);
}

/**
 * Persist the USER's locale in `~/.mnemosyne/config.json`, creating the file —
 * and the directory that holds it — when they are not there yet. Returns the
 * path written.
 *
 * WHY NOT WHERE `setLanguage` WRITES, WHICH IS THE WHOLE POINT OF THIS
 * FUNCTION. `setLanguage` targets whichever file `loadConfigFile` considers
 * active, project before user, so that changing one setting would never create
 * a project file that silently shadows the user's entire config. That reasoning
 * is sound for the settings it was written for: the tenant and the provider are
 * properties of the REPOSITORY, versioned and shared with whoever clones it.
 *
 * The locale is not one of them. It belongs to the HUMAN looking at the screen,
 * which is exactly why `describeLocale` reads the user file ABOVE the project
 * file — the one place in this house where that order is inverted, and it is
 * inverted on purpose (rule 5 of epic #141: the user picks the language). So
 * writing the locale into a project `mnemosyne.config.json` would file it BELOW
 * something that already wins, and `mnemosyne lang es` would print a line of
 * success while changing nothing at all for anybody who already has `locale` in
 * their own file. A setting has to be written where it is read.
 *
 * Routed through `writeConfigPatch` like every other write in this module: the
 * no-secrets gate and the strict schema apply, and unrelated keys survive.
 */
export interface UserLocaleWrite {
  /** The file the locale was written to. */
  readonly file: string;
  /** Where the unusable previous file was kept, when there was one. */
  readonly quarantined: string | null;
}

/**
 * True only when the file EXISTS and its CONTENT is unusable: it does not parse
 * as JSON, or the schema rejects it. A failure to READ it (EACCES, EIO…) is not
 * a verdict about the content, so it propagates instead of answering «broken».
 */
function existingConfigIsUnusable(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const text = fs.readFileSync(file, 'utf-8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return true;
  }
  return !configFileSchema.safeParse(raw).success;
}

export function setUserLocale(locale: Locale, home = os.homedir()): UserLocaleWrite {
  // A new file would hide the pre-rename user's other settings (e.g. jobs.run_due).
  const file = activeUserConfigPath(home);
  // `~/.mnemosyne/` does not exist on a machine that has never written a
  // config, and `writeConfigPatch` would die of ENOENT on the directory rather
  // than on the file. That is precisely the machine this command has to serve:
  // choosing a language is one of the first things a new user does.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  //
  // A BROKEN FILE MUST NOT TRAP THE USER IN IT — and a HEALTHY one must never
  // be mistaken for broken (Witness WIT-01, #286).
  //
  // The first version wrapped the whole write in a catch and treated ANY throw
  // as a corrupt file: an EIO or EACCES while WRITING a perfectly valid config
  // quarantined it, deleted it, and rewrote it as `{ locale }` alone — tenant
  // and provider gone, and a message claiming the file could not be read. So
  // the diagnosis now happens BEFORE the write, on the content alone: only a
  // file that does not parse, or that the schema rejects, is retired. Anything
  // that fails while reading or writing propagates untouched, and the file on
  // disk is whatever it was (`writeConfigPatch` replaces it atomically).
  //
  // Why retire at all: `src/i18n/locale.ts` skips an unreadable file on the
  // READ path with a warning, because dying over a stray comma is a new failure
  // worse than the defect. The same holds here — a person whose config broke
  // cannot fix it by choosing a language, which is what they came to do. The
  // evidence is kept (the quarantine copy is named by content hash, so retries
  // do not litter); if the copy cannot be made, nothing is deleted.
  if (existingConfigIsUnusable(file)) {
    const quarantined = quarantineInvalidConfig(file);
    if (quarantined === null) {
      throw new Error(
        `The configuration in ${file} is not valid, and a copy of it could not be kept aside, ` +
          'so it was left untouched. Fix or move the file, then choose the language again.'
      );
    }
    fs.rmSync(file, { force: true });
    return { file: writeConfigPatch({ locale }, undefined, file), quarantined };
  }
  // `cwd` goes unused once a target file is given — it only names the project
  // file this write is deliberately NOT making.
  return { file: writeConfigPatch({ locale }, undefined, file), quarantined: null };
}

/** The keys that hold a person's own language choice: the new one, then the legacy one. */
const USER_LANGUAGE_KEYS = ['locale', 'language'] as const;

export interface UserLocaleRemoval {
  /** The first user file changed, or the active path when nothing changed. */
  readonly file: string;
  /** The keys removed, in `USER_LANGUAGE_KEYS` order; empty when there were none. */
  readonly removed: ReadonlyArray<(typeof USER_LANGUAGE_KEYS)[number]>;
}

/**
 * Remove the USER's own language choice from both user config paths, so
 * the next rung of `describeLocale` decides again (MNE-001-469 · #653): the
 * folder's file, the language of the entity in context (#655), or the
 * default. It is the way back from `setUserLocale`.
 *
 * Both keys go. `locale` is what `mnemosyne lang` writes; `language` is what it
 * wrote before I11, and in the person's own file it is the same choice made
 * earlier. Every other key stays: the tenant and the provider are not this
 * command's to touch.
 *
 * NOTHING IS WRITTEN WHEN NOTHING CHANGES. No file, or a file with neither key,
 * returns an empty `removed` and leaves the bytes as they were. A file that is
 * not a JSON object is refused with its name and left alone: unlike
 * `setUserLocale`, removing a choice gives no new content to rescue the person
 * with, so quarantining their file would only take their other settings away.
 *
 * Not routed through `writeConfigPatch`, which merges and so cannot delete. The
 * result is the person's own object minus two keys, so no secret and no shape
 * the schema did not already have can enter; it is replaced through the same
 * atomic step.
 */
export function unsetUserLocale(home = os.homedir()): UserLocaleRemoval {
  const removed = new Set<(typeof USER_LANGUAGE_KEYS)[number]>();
  const updates: Array<{ file: string; rest: Record<string, unknown> }> = [];
  // The locale reader can fall through to the old file even when both exist.
  // Read both before writing so malformed state can't cause a partial unset.
  for (const file of [userConfigPath(home), legacyUserConfigPath(home)]) {
    if (!fs.existsSync(file)) continue;
    let existing: unknown;
    try {
      existing = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      existing = undefined;
    }
    if (!isPlainObject(existing)) {
      throw new Error(
        `The configuration in ${file} is not a valid JSON object, so it was left untouched. ` +
        'Fix or move the file, then remove the language again.'
      );
    }
    const keys = USER_LANGUAGE_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(existing, key));
    if (keys.length === 0) continue;
    for (const key of keys) {
      delete existing[key];
      removed.add(key);
    }
    updates.push({ file, rest: existing });
  }
  for (const { file, rest } of updates) replaceConfigFile(file, rest);
  return { file: updates[0]?.file ?? activeUserConfigPath(home), removed: USER_LANGUAGE_KEYS.filter((key) => removed.has(key)) };
}

// ─── Config writer (secret auto-routing) ───

// Well-known credential prefixes: Anthropic/OpenAI-style keys (sk-), GitHub
// PATs (ghp_), Slack bot tokens (xoxb-), AWS access key ids (AKIA), JWTs (eyJ).
const SECRET_VALUE_RE = /^(sk-|ghp_|xoxb-|AKIA|eyJ)/;
// More key shapes (MNE-001-445): NVIDIA's documented prefix (nvapi-), and the
// common shapes of xAI (xai-) and Google (AIza) keys. Not applied to a value
// that holds a PROFILE name (default_provider, a failover entry), because a
// profile may well be called «xai-vertex».
const PROVIDER_KEY_VALUE_RE = /^(nvapi-|xai-|AIza)/;
// A header value that carries its own token: `Authorization: Bearer <token>`.
const BEARER_VALUE_RE = /^Bearer\s+\S/i;
// Key names that normally carry credentials.
const SECRET_KEY_RE = /(key|token|secret|password)/i;
// The one legitimate value for a secret-named key: the NAME of an environment
// variable (api_key_env: "NOUS_API_KEY"), never the credential itself.
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

function assertNoSecrets(value: unknown, keyPath: string[]): void {
  if (typeof value === 'string') {
    const key = keyPath[keyPath.length - 1] ?? '';
    // Where the value is a profile name, not something that can carry a key.
    const valueIsProfileName =
      (keyPath.length === 1 && keyPath[0] === 'default_provider') ||
      (keyPath.length === 4 && keyPath[0] === 'providers' && keyPath[2] === 'failover');
    const valueIsHeader = keyPath.length === 4 && keyPath[0] === 'providers' && keyPath[2] === 'headers';
    const looksLikeSecretValue =
      SECRET_VALUE_RE.test(value) ||
      (!valueIsProfileName && PROVIDER_KEY_VALUE_RE.test(value)) ||
      (valueIsHeader && BEARER_VALUE_RE.test(value));
    // *_cmd keys hold credential-helper COMMANDS (api_key_cmd), not credentials;
    // the value-prefix check above still catches a raw key pasted into one.
    // Under `models` the key is a PROFILE name (one may well contain «token»);
    // the model id is judged by its value alone.
    const keyIsProfileName = keyPath.length === 2 && keyPath[0] === 'models';
    const secretNamedWithRawValue =
      !keyIsProfileName && SECRET_KEY_RE.test(key) && !/_cmd$/i.test(key) && !ENV_NAME_RE.test(value);
    if (looksLikeSecretValue || secretNamedWithRawValue) {
      throw new Error(
        `Refusing to write "${keyPath.join('.')}" to the config file: the value looks like a ` +
          'credential. Config files are shareable and may end up in git — put the secret in your shell or ' +
          '~/.mnemosyne/.env instead and reference it by variable name via api_key_env (or use api_key_cmd ' +
          'for a vault/credential helper).'
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoSecrets(v, [...keyPath, String(i)]));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoSecrets(v, [...keyPath, k]);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

/**
 * Merges a patch into the PROJECT config file (mnemosyne.config.json), or
 * into `targetFile` when given (e.g. the user-level config when it is the
 * active one), preserving unrelated keys. Two fail-closed gates, in order:
 *   1. SECRETS NEVER LAND IN THE CONFIG: any value that looks like a raw
 *      credential is refused with instructions to route it through .env +
 *      api_key_env (Hermes/OpenClaw secret auto-routing: the config stays
 *      shareable; only names of variables cross it).
 *   2. The merged result must satisfy the strict schema BEFORE writing —
 *      never persist a file that the very next load would quarantine.
 * Returns the path written.
 */
export function writeConfigPatch(
  patch: Record<string, unknown>,
  cwd = process.cwd(),
  targetFile?: string
): string {
  assertNoSecrets(patch, []);

  const file = targetFile ?? path.join(cwd, 'mnemosyne.config.json');
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    // Invalid existing JSON throws here (with no quarantine: we are not
    // loading it to run, and clobbering it would destroy the user's file).
    existing = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  }
  const merged = deepMerge(existing, patch);

  const parsed = parseForClient(configFileSchema, merged);
  if (!parsed.success) {
    const issues = parsed.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new Error(`Refusing to write an invalid configuration to ${file}: ${issues}`);
  }

  replaceConfigFile(file, merged);
  return file;
}

/**
 * REPLACED ATOMICALLY. Written beside the target and renamed over it, so a
 * write that dies halfway (EIO, a full disk, a killed process) leaves the
 * previous file whole instead of a truncated one; the mode of an existing file
 * is carried over so a 0600 config does not come back world-readable.
 */
function replaceConfigFile(file: string, contents: Record<string, unknown>): void {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(contents, null, 2) + '\n');
    if (fs.existsSync(file)) fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
