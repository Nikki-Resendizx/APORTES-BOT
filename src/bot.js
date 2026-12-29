require("dotenv").config();

const { Telegraf, Markup } = require("telegraf");
const { BOT_TOKEN, STORE_CHAT_ID, ADMIN_IDS, TIMEZONE } = require("./config");
const db = require("./storage");
const {
  fullName, varsHtml, hasVars, formatMessageHtml, topicName, registration, DEFAULT_REGISTRATION_TEMPLATE
} = require("./utils");

if (!BOT_TOKEN) throw new Error("Falta BOT_TOKEN");
if (!STORE_CHAT_ID) throw new Error("Falta STORE_CHAT_ID");

const bot = new Telegraf(BOT_TOKEN);
const isAdmin = (id) => ADMIN_IDS.includes(Number(id));
const pending = new Map();
const albumQueues = new Map();
const ensureLocks = new Map();

function queueForward(key, item, flush) {
  let queue = albumQueues.get(key);
  if (!queue) {
    let resolveDone, rejectDone;
    queue = {
      items: new Map(),
      timer: null,
      promise: new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; }),
      resolveDone,
      rejectDone
    };
    albumQueues.set(key, queue);
  }

  queue.items.set(item.messageId, item);
  clearTimeout(queue.timer);
  queue.timer = setTimeout(async () => {
    const current = albumQueues.get(key);
    if (current !== queue) return;

    const items = [...queue.items.values()].sort((a, b) => a.messageId - b.messageId);
    try {
      const result = await flush(items);
      queue.resolveDone(result);
    } catch (error) {
      console.error("forward album:", error);
      queue.rejectDone(error);
    } finally {
      if (albumQueues.get(key) === queue) albumQueues.delete(key);
    }
  }, 1200);

  return queue.promise;
}

// Telegram marca los mensajes reenviados con forward_origin (y, en versiones
// antiguas de la API, con forward_from/forward_from_chat/forward_sender_name).
// Solo estos mensajes deben conservar el encabezado real de "Reenviado de...".
function isForwardedMessage(message) {
  if (!message) return false;
  return !!(
    message.forward_origin ||
    message.forward_from ||
    message.forward_from_chat ||
    message.forward_sender_name ||
    message.is_automatic_forward
  );
}

async function copyAlbum(ctx, destinationChatId, sourceChatId, messageIds, extra = {}) {
  // copyMessages mantiene el álbum como álbum, pero NO lo convierte en reenvío.
  return ctx.telegram.callApi("copyMessages", {
    chat_id: destinationChatId,
    from_chat_id: sourceChatId,
    message_ids: messageIds,
    ...extra
  });
}

async function sendAlbum(ctx, destinationChatId, sourceChatId, items, extra = {}) {
  const messageIds = items.map((item) => item.messageId);
  // Un álbum recibido como reenvío se mantiene como reenvío. Un álbum
  // enviado directamente se copia, sin añadir "Reenviado de...".
  const forwarded = items.some((item) => item.forwarded);
  if (forwarded) {
    return ctx.telegram.forwardMessages(
      destinationChatId,
      sourceChatId,
      messageIds,
      extra
    );
  }
  return copyAlbum(ctx, destinationChatId, sourceChatId, messageIds, extra);
}

async function forwardUserMessage(ctx, user) {
  const message = ctx.message;
  if (!message?.message_id) return;

  if (message.media_group_id) {
    return queueForward(
      "user:" + user.userId + ":" + message.media_group_id,
      {
        messageId: message.message_id,
        forwarded: isForwardedMessage(message)
      },
      async (items) => sendAlbum(
        ctx,
        STORE_CHAT_ID,
        ctx.chat.id,
        items,
        { message_thread_id: user.threadId }
      )
    );
  }

  if (isForwardedMessage(message)) {
    return ctx.telegram.forwardMessage(
      STORE_CHAT_ID,
      ctx.chat.id,
      message.message_id,
      { message_thread_id: user.threadId }
    );
  }

  // Mensaje directo: copia normal, sin convertirlo en "Reenviado de...".
  return ctx.telegram.copyMessage(
    STORE_CHAT_ID,
    ctx.chat.id,
    message.message_id,
    { message_thread_id: user.threadId }
  );
}

async function forwardTopicMessage(ctx, user) {
  const message = ctx.message;
  if (!message?.message_id) return;

  if (message.media_group_id) {
    return queueForward(
      "topic:" + user.userId + ":" + message.media_group_id,
      {
        messageId: message.message_id,
        forwarded: isForwardedMessage(message)
      },
      async (items) => sendAlbum(
        ctx,
        user.userId,
        ctx.chat.id,
        items
      )
    );
  }

  if (isForwardedMessage(message)) {
    return ctx.telegram.forwardMessage(
      user.userId,
      ctx.chat.id,
      message.message_id
    );
  }

  // Respuesta normal desde el tema: copia normal, sin añadir un reenvío.
  return ctx.telegram.copyMessage(
    user.userId,
    ctx.chat.id,
    message.message_id
  );
}

function styleButton(text, url, callback_data, style) {
  return {
    text,
    style: style || undefined,
    ...(url ? { url } : { callback_data: callback_data || "INFO" })
  };
}

function keyboardFromButtons(buttons = []) {
  const rows = buttons.map((b) => [styleButton(b.text, b.url, b.callback, b.style)]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

function topicModerationKeyboard() {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          styleButton("🚷 Banear", null, "TOPIC_BAN", "danger"),
          styleButton("🚹 Desbanear", null, "TOPIC_UNBAN", "success")
        ],
        [styleButton("ℹ️ Información", null, "TOPIC_INFO", "primary")]
      ]
    }
  };
}

function registrationButtons() {
  const saved = db.getRegistrationButtons();
  return saved || [
    { text: "🚷 Banear", callback: "TOPIC_BAN", style: "danger" },
    { text: "🚹 Desbanear", callback: "TOPIC_UNBAN", style: "success" },
    { text: "ℹ️ Información", callback: "TOPIC_INFO", style: "primary" }
  ];
}

function registrationKeyboard() {
  const buttons = registrationButtons();
  return {
    inline_keyboard: [
      buttons.filter(b => b.text !== "ℹ️ Información").map(b => styleButton(b.text, b.url, b.callback, b.style)),
      buttons.filter(b => b.text === "ℹ️ Información").map(b => styleButton(b.text, b.url, b.callback, b.style))
    ].filter(row => row.length)
  };
}

async function topicUser(ctx) {
  const threadId = ctx.callbackQuery?.message?.message_thread_id ?? ctx.message?.message_thread_id;
  if (Number(ctx.chat?.id) !== STORE_CHAT_ID || !threadId) return null;
  return db.findByThread(threadId);
}

function welcomeKeyboard() {
  return Markup.inlineKeyboard(
    db.getWelcomeButtons().length
      ? db.getWelcomeButtons().map((b) => [styleButton(b.text, b.url, b.callback, b.style)])
      : [[styleButton("ℹ️ Información", null, "INFO", "primary")]]
  );
}

function adminMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("👤 Plantilla de usuario", "REG_MENU")],
    [Markup.button.callback("👋 Bienvenida", "W_MENU")],
    [Markup.button.callback("📝 Plantillas y textos", "CMD_MENU")],
    [Markup.button.callback("📊 Estadísticas", "ADMIN_STATS")],
    [Markup.button.callback("🧹 Limpiar temas vacíos", "ADMIN_SCAN_EMPTY")],
    [Markup.button.callback("♻️ Reiniciar bot / liberar RAM", "ADMIN_RESTART_MENU")],
    [Markup.button.callback("⚡ Respuestas rápidas", "QR_MENU")]
  ]);
}

function defaultCommandSource(command) {
  const defaults = {
    help: {
      text: [
        "🔥😈𝐀𝐏𝐎𝐑𝐓𝐄𝐒 𝐗𝐗𝐗😈🔥",
        "Bienvenido. Este bot está destinado a recibir aportes +18 de contenido casero.",
        "",
        "📩 ¿QUÉ TIPO DE APORTES RECIBIMOS?",
        "",
        "• 📸 Fotos y contenido de imagen",
        "• 🎥 Videos caseros",
        "• 🎞️ Álbumes de fotos y videos",
        "• 🔗 Enlaces relacionados con el aporte",
        "• 📄 Archivos multimedia",
        "• 🔄 Contenido reenviado",
        "",
        "Tu aporte será recibido y gestionado dentro de un espacio privado de atención.",
        "",
        "🤖 COMANDOS DISPONIBLES",
        "",
        "/start",
        "🚀 Iniciar el bot: Crea o recupera tu espacio de atención y muestra el menú principal.",
        "",
        "/help",
        "❓ Ayuda: Muestra esta información, incluyendo los tipos de aportes aceptados y los comandos disponibles.",
        "",
        "/info",
        "👤 Mi información: Muestra la información asociada a tu usuario dentro del bot.",
        "",
        "/status",
        "📊 Estado: Consulta el estado actual de tu registro y atención.",
        "",
        "/cancel",
        "❌ Cancelar: Cancela la operación o proceso que estés realizando actualmente.",
        "",
        "📤 ¿CÓMO ENVIAR UN APORTE?",
        "",
        "Simplemente utiliza el bot para enviar tu contenido +18 de carácter casero.",
        "",
        "Puedes enviar una foto, video, álbum, archivo, enlace o contenido reenviado. No necesitas utilizar un comando especial para cada tipo de contenido.",
        "",
        "🔞 Contenido exclusivo para mayores de 18 años.",
        "",
        "📌 Importante: Envía únicamente contenido que tengas derecho a compartir y que cumpla con las normas de Telegram y la legislación aplicable."
      ].join("\n"),
      entities: []
    },
    info: {
      text: "👤 Mi información\n\n📝 Nombre: {nombre}\n🔗 Username: {username}\n🆔 ID: {userid}\n⭐ Premium: {premium}\n🌐 Idioma: {idioma}",
      entities: []
    },
    status: {
      text: "📊 ESTADO\n\n🤖 APORTES-BOT activo.\n🕐 Zona horaria: {timezone}",
      entities: []
    },
    cancel: { text: "❌ Operación cancelada.", entities: [] }
  };
  return defaults[command] || { text: "", entities: [] };
}

function commandTextMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("📖 /help", "CMD_EDIT_help"), Markup.button.callback("👤 /info", "CMD_EDIT_info")],
    [Markup.button.callback("📊 /status", "CMD_EDIT_status"), Markup.button.callback("❌ /cancel", "CMD_EDIT_cancel")],
    [Markup.button.callback("👋 /start", "W_MENU")],
    [Markup.button.callback("📋 Ver comandos", "CMD_LIST")],
    [Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]
  ]);
}

function commandTextSource(command) {
  return db.getCommandText(command) || defaultCommandSource(command);
}

function welcomeMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("📝 Texto", "W_TXT"), Markup.button.callback("🖼️ Multimedia", "W_MEDIA")],
    [Markup.button.callback("🔘 Botones", "W_BUTTONS"), Markup.button.callback("👁️ Vista previa", "W_PREVIEW")],
    [Markup.button.callback("🧩 Variables", "W_VARS")],
    [Markup.button.callback("🗑️ Eliminar bienvenida", "W_DELETE")],
    [Markup.button.callback("⚡ Respuestas rápidas", "QR_MENU")],
    [Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]
  ]);
}

function quickMenu(command) {
  return Markup.inlineKeyboard([
    [Markup.button.callback("📝 Texto", "QR_TEXT")],
    [Markup.button.callback("🖼️ Multimedia + texto", "QR_MEDIA")],
    [Markup.button.callback("🔘 Botones Style", "QR_BUTTONS")],
    [Markup.button.callback("👁️ Vista previa", "QR_PREVIEW")],
    [Markup.button.callback("✅ Guardar", "QR_DONE")],
    [Markup.button.callback("🔙 Volver", "QR_MENU")]
  ]);
}

function quickButtonMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("➕ Agregar botón", "QR_BTN_ADD")],
    [Markup.button.callback("🗑️ Borrar botones", "QR_BTN_CLEAR")],
    [Markup.button.callback("🔙 Volver", "QR_CONFIG")]
  ]);
}

function sourceFromMessage(ctx) {
  const m = ctx.message || {};
  const isMedia = !!(m.photo || m.video || m.document || m.audio || m.voice || m.animation);
  const text = m.text ?? m.caption ?? "";
  const entities = m.entities ?? m.caption_entities ?? [];

  // Telegram 10.x puede entregar contenido creado con el editor de
  // ARTÍCULOS como Rich Message. En ese caso el formato no necesariamente
  // viene en message.entities; llega en message.rich_message.
  const richMessage = m.rich_message || null;

  return {
    chatId: ctx.chat.id,
    messageId: m.message_id,
    text,
    entities,
    richMessage,
    media: isMedia
  };
}

function sourceHasVars(source) {
  if (!source) return false;
  if (hasVars(source.text)) return true;
  if (source.richMessage) {
    try {
      return /\{(?:mencion|nombre|username|userid|premium|idioma|registro|biografia|estado|timezone)\}/i.test(JSON.stringify(source.richMessage));
    } catch {}
  }
  return false;
}

function richMessageWithVars(richMessage, user) {
  if (!richMessage) return richMessage;
  const values = {
    mencion: fullName(user),
    nombre: fullName(user),
    username: user?.username ? "@" + user.username : "Sin username",
    userid: String(user?.id ?? ""),
    premium: user?.is_premium ? "Sí" : "No",
    idioma: user?.language_code || user?.languageCode || "No disponible",
    registro: user?.createdAt ? new Intl.DateTimeFormat("es-MX", { timeZone: TIMEZONE, dateStyle: "short", timeStyle: "medium", hour12: false }).format(new Date(user.createdAt)) : "",
    biografia: user?.bio || "",
    estado: db.isBanned(user?.id) ? "Baneado" : (user?.blocked ? "No disponible" : "Activo"),
    timezone: TIMEZONE
  };
  const replace = (value) => typeof value === "string"
    ? value.replace(/\{(mencion|nombre|username|userid|premium|idioma|registro|biografia|estado|timezone)\}/gi, (_, key) => values[key.toLowerCase()] ?? "")
    : value;
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return replace(value);
  };
  return walk(richMessage);
}

function defaultWelcome() {
  return {
    text: "👋 Bienvenido.\n\nEnvía tu mensaje y será enviado al equipo.\n\n{nombre} • {username} • {userid}",
    entities: []
  };
}

async function sendStoredSource(ctx, source, user, buttons) {
  if (!source) return false;
  const reply_markup = keyboardFromButtons(buttons);

  // Si el editor de Telegram entregó un ARTÍCULO/Rich Message, conservarlo
  // como tal. copyMessage es la vía más fiel porque mantiene exactamente los
  // bloques, incluido el BLOQUE DESPLEGABLE.
  if (source.richMessage && !sourceHasVars(source)) {
    try {
      await ctx.telegram.copyMessage(ctx.chat.id, source.chatId, source.messageId, { reply_markup });
      return true;
    } catch (error) {
      console.error("copy stored rich source:", error);
    }
  }

  if (!sourceHasVars(source)) {
    try {
      await ctx.telegram.copyMessage(ctx.chat.id, source.chatId, source.messageId, { reply_markup });
      return true;
    } catch (error) {
      console.error("copy stored source:", error);
    }
  }

  // Si el ARTÍCULO usa Rich Messages y además contiene variables, mantenemos
  // la estructura de bloques y sustituimos las variables dentro de sus textos.
  if (source.richMessage) {
    try {
      await ctx.telegram.callApi("sendRichMessage", {
        chat_id: ctx.chat.id,
        rich_message: richMessageWithVars(source.richMessage, user),
        reply_markup
      });
      return true;
    } catch (error) {
      console.error("send stored rich source with vars:", error);
    }
  }

  const html = formatMessageHtml(source.text || "", source.entities || [], user);
  if (!source.media) {
    await ctx.reply(html || " ", { parse_mode: "HTML", reply_markup });
    return true;
  }

  try {
    await ctx.telegram.copyMessage(ctx.chat.id, source.chatId, source.messageId, {
      caption: html || undefined,
      parse_mode: "HTML",
      reply_markup
    });
    return true;
  } catch (error) {
    console.error("copy stored media:", error);
    return false;
  }
}

async function fetchProfile(ctx) {
  const base = ctx.from || {};
  let chat = {};
  try { chat = await ctx.telegram.getChat(base.id); } catch (error) { console.error("get user chat:", error); }

  return {
    userId: base.id,
    id: base.id,
    first_name: base.first_name,
    last_name: base.last_name,
    username: base.username,
    is_premium: !!base.is_premium,
    language_code: base.language_code || "",
    bio: chat.bio || "",
  };
}

async function refreshRegistrationCard(ctx, user, previousPhotoFileId = "") {
  if (!user?.threadId || !user.registrationMessageId) return;
  const info = registration({ ...user, banned: db.isBanned(user.userId) }, db.getRegistrationTemplate());
  const reply_markup = registrationKeyboard();

  try {
    if (user.profilePhotoFileId && user.profilePhotoFileId !== previousPhotoFileId) {
      const edited = await ctx.telegram.editMessageMedia(
        STORE_CHAT_ID,
        user.registrationMessageId,
        undefined,
        {
          type: "photo",
          media: user.profilePhotoFileId,
          caption: info,
          parse_mode: "HTML"
        },
        { reply_markup }
      );
      if (user.registrationMessageType !== "photo") user.registrationMessageType = "photo";
      return edited;
    }

    if (user.registrationMessageType === "photo") {
      await ctx.telegram.editMessageCaption(
        STORE_CHAT_ID,
        user.registrationMessageId,
        undefined,
        info,
        { parse_mode: "HTML", reply_markup }
      );
    } else {
      await ctx.telegram.editMessageText(
        STORE_CHAT_ID,
        user.registrationMessageId,
        undefined,
        info,
        { parse_mode: "HTML", reply_markup }
      );
    }
  } catch (error) {
    const description = String(error?.description || error?.message || "").toLowerCase();
    if (!description.includes("message is not modified")) {
      console.error("refresh registration card:", error);
    }
  }
}

async function ensureInternal(ctx) {
  if (!ctx.from || ctx.chat.type !== "private") return null;
  if (db.isBanned(ctx.from.id)) return null;

  const previous = db.getUser(ctx.from.id);
  if (previous?.blocked) db.markBlocked(ctx.from.id, false);

  let user = db.getUser(ctx.from.id);

  if (user?.threadId) {
    // Telegram no envía un evento al bot cuando un admin elimina manualmente un tema.
    // Validamos el thread sin publicar mensajes. Si ya no existe, se registra como
    // una nueva conversación y se crea un tema completamente nuevo.
    let topicExists = true;
    try {
      await ctx.telegram.sendChatAction(STORE_CHAT_ID, "typing", {
        message_thread_id: user.threadId
      });
    } catch (error) {
      const description = String(error?.description || error?.message || "").toLowerCase();
      const topicGone =
        description.includes("message thread not found") ||
        description.includes("topic was deleted") ||
        description.includes("thread not found") ||
        description.includes("forum topic not found");
      if (topicGone) {
        topicExists = false;
        console.log("🧹 Tema anterior eliminado; se creará uno nuevo:", user.userId, user.threadId);
      } else {
        // Si el error no indica que el tema fue eliminado, no destruimos el registro.
        console.error("validate user topic:", user.userId, error);
      }
    }

    if (topicExists) {
      const previousPhotoFileId = user.profilePhotoFileId || "";
      const profile = await fetchProfile(ctx);
    try {
      const photos = await ctx.telegram.getUserProfilePhotos(ctx.from.id, { limit: 1 });
      profile.profilePhotoFileId = photos.total_count && photos.photos[0]?.[0]
        ? photos.photos[0][0].file_id
        : "";
    } catch (error) {
      console.error("refresh user photo:", error);
    }
    user = { ...user, ...profile };
    db.setUser(ctx.from.id, user);
    await refreshRegistrationCard(ctx, user, previousPhotoFileId);
      db.setUser(ctx.from.id, user);
      return user;
    }
  }

  // El tema anterior fue eliminado manualmente desde Telegram. No reutilizamos
  // su registro: el siguiente contacto genera un registro/conversación nueva.
  user = null;

  const topic = await ctx.telegram.createForumTopic(STORE_CHAT_ID, topicName(ctx.from));
  const profile = await fetchProfile(ctx);
  let photos = { total_count: 0, photos: [] };
  try {
    photos = await ctx.telegram.getUserProfilePhotos(ctx.from.id, { limit: 1 });
  } catch (error) {
    console.error("get user photo:", error);
  }

  user = {
    ...profile,
    profilePhotoFileId: photos.total_count && photos.photos[0]?.[0]
      ? photos.photos[0][0].file_id
      : "",
    threadId: topic.message_thread_id,
    createdAt: new Date().toISOString(),
    hasConversation: false
  };

  db.setUser(ctx.from.id, user);
  const info = registration(user, db.getRegistrationTemplate());

  try {
    const opts = {
      message_thread_id: user.threadId,
      parse_mode: "HTML",
      reply_markup: registrationKeyboard()
    };

    if (photos.total_count && photos.photos[0]?.[0]) {
      const sent = await ctx.telegram.sendPhoto(
        STORE_CHAT_ID,
        photos.photos[0][0].file_id,
        { ...opts, caption: info }
      );
      user.registrationMessageId = sent.message_id;
      user.registrationMessageType = "photo";
    } else {
      const sent = await ctx.telegram.sendMessage(STORE_CHAT_ID, info, opts);
      user.registrationMessageId = sent.message_id;
      user.registrationMessageType = "text";
    }

    db.setUser(ctx.from.id, user);
  } catch (error) {
    console.error("registration notice:", error);
    const sent = await ctx.telegram.sendMessage(STORE_CHAT_ID, info, {
      message_thread_id: user.threadId,
      parse_mode: "HTML",
      reply_markup: registrationKeyboard()
    }).catch(() => null);

    if (sent) {
      user.registrationMessageId = sent.message_id;
      user.registrationMessageType = "text";
      db.setUser(ctx.from.id, user);
    }
  }
  return user;
}

async function sendWelcome(ctx) {
  const user = await ensure(ctx);
  if (!user) return ctx.reply("🚫 No tienes acceso a este bot.");

  const stored = db.getWelcomeSource();
  if (stored && await sendStoredSource(ctx, stored, ctx.from, db.getWelcomeButtons())) return;

  const legacy = db.getWelcome();
  const source = typeof legacy === "string" ? { text: legacy, entities: [] } : (legacy || defaultWelcome());
  const html = formatMessageHtml(source.text || "", source.entities || [], ctx.from);
  return ctx.reply(html, { parse_mode: "HTML", ...welcomeKeyboard() });
}

bot.start(sendWelcome);
bot.help((ctx) => sendStoredSource(ctx, commandTextSource("help"), ctx.from, []));
bot.action("TOPIC_BAN", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const user = await topicUser(ctx);
  if (!user) return ctx.reply("❌ No pude identificar al usuario de este tema.");
  if (db.isBanned(user.userId)) return ctx.reply("🚫 Este usuario ya está baneado.");
  return ctx.reply(
    "⚠️ CONFIRMAR BANEO\n\n👤 " + fullName(user) + "\n🆔 " + user.userId +
    "\n\n¿Quieres bloquear a este usuario?",
    Markup.inlineKeyboard([[
      Markup.button.callback("🔨 CONFIRMAR", "TOPIC_BAN_CONFIRM"),
      Markup.button.callback("❌ CANCELAR", "TOPIC_BAN_CANCEL")
    ]])
  );
});

bot.action("TOPIC_BAN_CONFIRM", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const user = await topicUser(ctx);
  if (!user) return ctx.reply("❌ No pude identificar al usuario de este tema.");
  db.ban(user.userId);
  return ctx.editMessageText(
    "🔨 USUARIO BANEADO\n\n👤 " + fullName(user) + "\n🆔 " + user.userId +
    "\n\nEl bot dejará de atender sus mensajes hasta que sea desbaneado.",
    topicModerationKeyboard()
  );
});

bot.action("TOPIC_BAN_CANCEL", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  return ctx.editMessageText("❌ Baneo cancelado.", topicModerationKeyboard());
});

bot.action("TOPIC_UNBAN", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const user = await topicUser(ctx);
  if (!user) return ctx.reply("❌ No pude identificar al usuario de este tema.");
  if (!db.isBanned(user.userId)) return ctx.reply("ℹ️ Este usuario no está baneado.");
  db.unban(user.userId);
  return ctx.reply("🔓 Usuario desbaneado. Ya puede volver a utilizar el bot.", topicModerationKeyboard());
});

bot.action("TOPIC_INFO", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const user = await topicUser(ctx);
  if (!user) return ctx.reply("❌ No pude identificar al usuario de este tema.");
  return ctx.reply(
    "ℹ️ INFORMACIÓN DEL USUARIO\n\n" +
    "📝 Nombre: " + fullName(user) + "\n" +
    "🔗 Username: " + (user.username ? "@" + user.username : "Sin username") + "\n" +
    "🆔 ID: " + user.userId + "\n" +
    "⭐ Premium: " + (user.is_premium ? "Sí" : "No") + "\n" +
    "🌐 Idioma: " + (user.language_code || "No disponible") + "\n" +
    "📅 Registro: " + (user.createdAt || "Sin dato") +
    (user.bio ? "\n\n📖 Biografía:\n" + user.bio : "") +
    "\n\n🟢 Estado: " + (db.isBanned(user.userId) ? "Baneado" : (user.blocked ? "No disponible" : "Activo"))
  );
});

bot.action("INFO", async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply("👤 " + fullName(ctx.from) + "\n🆔 " + ctx.from.id);
});
bot.command("info", async (ctx) => {
  const user = db.getUser(ctx.from.id);
  await ctx.reply("👤 " + fullName(ctx.from) + "\n🆔 " + ctx.from.id + "\n🧵 Tema: " + (user?.threadId || "no creado"));
});
bot.command("status", (ctx) => ctx.reply("🤖 APORTES-BOT activo.\n🕐 " + TIMEZONE));
bot.command("resetusers", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Solo administradores.");
  const total = db.getUsers().length;
  db.resetUsers();
  return ctx.reply("🧹 REGISTROS LIMPIADOS\n\n👥 Usuarios eliminados del registro: " + total + "\n\nLos temas existentes NO se eliminan. Si un usuario vuelve a escribir o usar /start, se registrará de nuevo y se creará un tema nuevo.");
});
bot.command("cancel", (ctx) => {
  pending.delete(ctx.from.id);
  return sendStoredSource(ctx, commandTextSource("cancel"), ctx.from, []);
});

bot.command("admin", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Solo administradores.");
  return ctx.reply("⚙️ PANEL DE ADMINISTRACIÓN", adminMenu());
});

bot.action("ADMIN_MENU", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return ctx.editMessageText("⛔ Solo administradores.");
  return ctx.editMessageText("⚙️ PANEL DE ADMINISTRACIÓN", adminMenu());
});

bot.action("ADMIN_STATS", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  const stats = db.getStats();
  return ctx.reply(
    "📊 ESTADÍSTICAS DE USUARIOS\n\n" +
    "👥 Total registrados: " + stats.total + "\n" +
    "🚫 Usuarios que bloquearon al bot: " + stats.blocked + "\n" +
    "🔨 Usuarios baneados: " + stats.banned + "\n" +
    "🧵 Temas registrados: " + stats.activeTopics,
    Markup.inlineKeyboard([
      [Markup.button.callback("🔄 Actualizar", "ADMIN_STATS")],
      [Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]
    ])
  );
});

function emptyRegisteredTopics() {
  return db.getUsers().filter((u) => {
    if (!u.threadId || u.conversationStartedAt) return false;

    const pendingAlbum = [...albumQueues.keys()].some((key) =>
      key.startsWith("user:" + u.userId + ":")
    );
    if (pendingAlbum) return false;

    if (ensureLocks.has(Number(u.userId))) return false;

    return true;
  });
}

bot.action("ADMIN_RESTART_MENU", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.reply(
    "♻️ REINICIAR BOT Y LIBERAR RAM\n\n" +
    "Esto reiniciará el proceso del bot. Los usuarios y configuraciones guardados en data/state.json se conservarán, pero se interrumpirán brevemente las operaciones en curso.\n\n" +
    "La plataforma de hosting debe tener activado el reinicio automático del proceso para que el bot vuelva a arrancar.",
    Markup.inlineKeyboard([
      [Markup.button.callback("♻️ CONFIRMAR REINICIO", "ADMIN_RESTART_CONFIRM")],
      [Markup.button.callback("❌ Cancelar", "ADMIN_MENU")]
    ])
  );
});

bot.action("ADMIN_RESTART_CONFIRM", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  await ctx.reply("♻️ Reinicio solicitado por el administrador. El bot volverá a iniciar si el hosting tiene reinicio automático.");
  // Vaciar referencias temporales antes de terminar el proceso.
  pending.clear();
  albumQueues.clear();
  ensureLocks.clear();
  setTimeout(() => process.exit(0), 800);
});

bot.action("ADMIN_SCAN_EMPTY", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;

  try {
    const me = await ctx.telegram.getMe();
    const member = await ctx.telegram.getChatMember(STORE_CHAT_ID, me.id);
    const canDelete = member?.status === "creator" ||
      (member?.status === "administrator" && member?.can_delete_messages);

    if (!canDelete) {
      return ctx.reply(
        "❌ NO PUEDO ELIMINAR TEMAS\n\n" +
        "El bot necesita ser administrador del grupo con permiso para eliminar mensajes/temas.\n\n" +
        "Activa en Telegram el permiso de administración para eliminar mensajes.",
        Markup.inlineKeyboard([[Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]])
      );
    }
  } catch (error) {
    console.error("check topic delete permissions:", error);
    return ctx.reply(
      "⚠️ No pude comprobar los permisos del bot en el grupo. Revisa que sea administrador y tenga permisos para eliminar mensajes.",
      Markup.inlineKeyboard([[Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]])
    );
  }

  const empty = emptyRegisteredTopics();
  if (!empty.length) {
    return ctx.reply(
      "🧹 ESCANEO DE TEMAS\n\n" +
      "✅ No encontré temas vacíos registrados por el bot.\n\n" +
      "La limpieza considera vacíos los temas donde el usuario todavía no ha enviado ningún mensaje.",
      Markup.inlineKeyboard([[Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]])
    );
  }

  return ctx.reply(
    "🧹 ESCANEO DE TEMAS\n\n" +
    "Encontrados: " + empty.length + " tema(s) sin conversación.\n\n" +
    "Son temas creados por el bot donde el usuario todavía no ha enviado ningún mensaje.\n" +
    "Los mensajes que haya escrito el administrador no impiden la limpieza.\n\n" +
    "¿Quieres eliminarlos todos?",
    Markup.inlineKeyboard([[
      Markup.button.callback("🗑️ ELIMINAR TODOS", "ADMIN_DELETE_EMPTY"),
      Markup.button.callback("❌ CANCELAR", "ADMIN_MENU")
    ]])
  );
});

bot.action("ADMIN_DELETE_EMPTY", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;

  const empty = emptyRegisteredTopics();
  let deleted = 0;
  let failed = 0;
  const errors = [];

  for (const candidate of empty) {
    // El escaneo y la eliminación no son atómicos. El usuario puede escribir
    // mientras el administrador confirma. Releemos el registro justo antes
    // de borrar para no eliminar una conversación que acaba de comenzar.
    const user = db.getUser(candidate.userId);
    if (!user || Number(user.threadId) !== Number(candidate.threadId) || user.conversationStartedAt) {
      continue;
    }
    if (ensureLocks.has(Number(user.userId))) continue;
    const pendingAlbum = [...albumQueues.keys()].some((key) =>
      key.startsWith("user:" + user.userId + ":")
    );
    if (pendingAlbum) continue;

    try {
      await ctx.telegram.deleteForumTopic(STORE_CHAT_ID, Number(user.threadId));
      // Solo eliminamos el registro si sigue apuntando al mismo tema.
      const current = db.getUser(user.userId);
      if (current && Number(current.threadId) === Number(user.threadId) && !current.conversationStartedAt) {
        db.deleteUser(user.userId);
        deleted++;
      }
    } catch (error) {
      failed++;
      const description = String(error?.description || error?.message || "Error desconocido");
      errors.push("• " + user.threadId + ": " + description);
      console.error("delete empty topic:", user.threadId, error);
    }
  }

  let result =
    "🧹 LIMPIEZA COMPLETADA\n\n" +
    "🗑️ Eliminados: " + deleted + "\n" +
    "⚠️ No eliminados: " + failed;

  if (errors.length) {
    result += "\n\n❗ ERRORES:\n" + errors.slice(0, 10).join("\n");
  }

  result += "\n\nSi un usuario vuelve a usar /start o escribe al bot, se creará un tema nuevo.";

  return ctx.editMessageText(result, adminMenu());
});

async function ensure(ctx) {
  const userId = Number(ctx.from?.id);
  if (!userId) return ensureInternal(ctx);
  const existing = ensureLocks.get(userId);
  if (existing) return existing;
  const promise = ensureInternal(ctx).finally(() => {
    if (ensureLocks.get(userId) === promise) ensureLocks.delete(userId);
  });
  ensureLocks.set(userId, promise);
  return promise;
}

async function refreshAllRegistrationCards(ctx) {
  for (const user of db.getUsers()) {
    try { await refreshRegistrationCard(ctx, user, user.profilePhotoFileId || ""); }
    catch (error) { console.error("refresh registration template:", user.userId, error); }
  }
}

function registrationMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("📝 Editar plantilla", "REG_EDIT")],
    [Markup.button.callback("👁️ Vista previa", "REG_PREVIEW")],
    [Markup.button.callback("🧩 Variables", "REG_VARS")],
    [Markup.button.callback("🔘 Botones Style", "REG_BUTTONS")],
    [Markup.button.callback("♻️ Restaurar predeterminada", "REG_RESET")],
    [Markup.button.callback("🔙 Panel principal", "ADMIN_MENU")]
  ]);
}

bot.action("REG_MENU", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.editMessageText(
    "👤 PLANTILLA DE USUARIO\n\n" +
    "Esta plantilla controla la tarjeta que aparece en cada tema de usuario.\n\n" +
    "🖼️ La foto de perfil NO forma parte del texto: el bot la muestra automáticamente si existe.\n" +
    "🔘 Los botones tampoco forman parte del texto: se muestran como botones Style nativos de Telegram.",
    registrationMenu()
  );
});

bot.action("REG_EDIT", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  pending.set(ctx.from.id, { type: "registration_template" });
  const current = db.getRegistrationTemplate();
  const sample = current?.text || DEFAULT_REGISTRATION_TEMPLATE;
  return ctx.reply(
    "📝 ENVÍA LA NUEVA PLANTILLA\n\n" +
    "Puedes escribirla y aplicarle formato directamente desde Telegram.\n\n" +
    "Variables disponibles:\n" +
    "{mencion} {nombre} {username} {userid}\n" +
    "{premium} {idioma} {registro} {biografia} {estado}\n\n" +
    "La foto de perfil y los botones se agregan automáticamente; no escribas «🖼️ Foto de perfil» en la plantilla.\n\n" +
    "Plantilla actual:\n\n" + sample,
    Markup.inlineKeyboard([[Markup.button.callback("❌ Cancelar", "REG_MENU")]])
  );
});

bot.action("REG_VARS", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.reply(
    "🧩 VARIABLES DE LA PLANTILLA\n\n" +
    "{mencion} → nombre con mención clicable\n" +
    "{nombre} → nombre completo\n" +
    "{username} → @username\n" +
    "{userid} → ID de Telegram\n" +
    "{premium} → Sí / No\n" +
    "{idioma} → idioma del usuario\n" +
    "{registro} → fecha y hora de registro\n" +
    "{biografia} → biografía, si existe\n" +
    "{estado} → Activo / No disponible / Baneado"
  );
});

bot.action("REG_PREVIEW", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  const previewUser = await fetchProfile(ctx);
  previewUser.createdAt = new Date().toISOString();
  previewUser.banned = false;
  const source = db.getRegistrationTemplate() || { text: DEFAULT_REGISTRATION_TEMPLATE, entities: [] };
  const html = registration(previewUser, source);
  const buttons = registrationKeyboard();
  let sent;
  try {
    const photos = await ctx.telegram.getUserProfilePhotos(ctx.from.id, { limit: 1 });
    if (photos.total_count && photos.photos[0]?.[0]) {
      sent = await ctx.telegram.sendPhoto(ctx.chat.id, photos.photos[0][0].file_id, {
        caption: html,
        parse_mode: "HTML",
        reply_markup: buttons.inline_keyboard
      });
    } else {
      sent = await ctx.reply(html, { parse_mode: "HTML", reply_markup: buttons.inline_keyboard });
    }
  } catch (error) {
    console.error("registration preview:", error);
    sent = await ctx.reply(html, { parse_mode: "HTML", reply_markup: buttons.inline_keyboard });
  }
  return ctx.reply("👆 Vista previa de la tarjeta.", registrationMenu());
});

bot.action("REG_BUTTONS", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.reply(
    "🔘 BOTONES STYLE\n\n" +
    "La distribución queda:\n" +
    "🚷 Banear = danger (rojo) | 🚹 Desbanear = success (verde)\n" +
    "ℹ️ Información = primary (azul)\n\n" +
    "Son botones nativos Style de Telegram.",
    Markup.inlineKeyboard([
      [Markup.button.callback("♻️ Restaurar botones", "REG_BTN_RESET")],
      [Markup.button.callback("🔙 Volver", "REG_MENU")]
    ])
  );
});

bot.action("REG_BTN_RESET", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  db.setRegistrationButtons(null);
  return ctx.editMessageText("✅ Botones restaurados a Style nativo de Telegram.", registrationMenu());
});

bot.action("REG_RESET", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  db.setRegistrationTemplate(null);
  return ctx.editMessageText("♻️ Plantilla predeterminada restaurada.", registrationMenu());
});

bot.action("CMD_MENU", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.editMessageText(
    "📝 PLANTILLAS Y TEXTOS\n\n" +
    "Edita el contenido de los comandos directamente desde Telegram.\n\n" +
    "✨ Envía el texto ya formateado y el bot guardará las entidades nativas de Telegram.\n" +
    "🔥 Se conservan especialmente ARTÍCULOS / BLOQUES DESPLEGABLES, además de enlaces, citas, spoilers, código, listas y emojis personalizados.\n\n" +
    "Si usas variables, el bot reconstruye el formato al sustituirlas.",
    commandTextMenu()
  );
});

bot.action("CMD_LIST", async (ctx) => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  return ctx.reply(
    "🤖 COMANDOS DISPONIBLES\n\n" +
    "/start → Bienvenida\n" +
    "/help → Ayuda\n" +
    "/info → Información del usuario\n" +
    "/status → Estado del bot\n" +
    "/cancel → Cancelar operación\n\n" +
    "⚡ Los comandos creados en Respuestas rápidas también admiten este sistema de formato."
  );
});

for (const command of ["help", "info", "status", "cancel"]) {
  bot.action("CMD_EDIT_" + command, async (ctx) => {
    await ctx.answerCbQuery();
    if (!isAdmin(ctx.from.id)) return;
    pending.set(ctx.from.id, { type: "command_text", command });
    return ctx.reply(
      "📝 EDITAR /" + command + "\n\n" +
      "Envía UN mensaje exactamente como quieres que lo reciba el usuario.\n\n" +
      "✅ Formato nativo de Telegram\n" +
      "🔥 ARTÍCULOS / BLOQUES DESPLEGABLES\n" +
      "🔗 Enlaces y citas\n" +
      "🙈 Spoilers\n" +
      "💻 Código\n" +
      "📋 Listas\n" +
      "😀 Emojis personalizados\n\n" +
      "Variables: {mencion} {nombre} {username} {userid} {premium} {idioma} {registro} {biografia} {estado} {timezone}",
      Markup.inlineKeyboard([[Markup.button.callback("❌ Cancelar", "CMD_MENU")]])
    );
  });
}

bot.command("setwelcome", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Solo administradores.");
  return ctx.reply("👋 CONFIGURAR BIENVENIDA\n\nElige qué quieres configurar:", welcomeMenu());
});

bot.action("W_MENU", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  return ctx.editMessageText("👋 CONFIGURAR BIENVENIDA\n\nElige una opción:", welcomeMenu());
});

bot.action("W_TXT", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  pending.set(ctx.from.id, { type: "welcome_text" });
  return ctx.reply(
    "Envía UN mensaje exactamente como quieres que lo reciba el usuario.\n\n" +
    "✅ Formato nativo de Telegram\n" +
    "🔥 ARTÍCULOS / BLOQUES DESPLEGABLES\n" +
    "🔗 Enlaces y citas\n" +
    "🙈 Spoilers\n" +
    "💻 Código\n" +
    "📋 Listas\n" +
    "😀 Emojis personalizados\n\n" +
    "Variables: {mencion} {nombre} {username} {userid} {premium} {idioma} {registro} {biografia} {estado} {timezone}",
    Markup.inlineKeyboard([[Markup.button.callback("❌ Cancelar", "W_MENU")]])
  );
});

bot.action("W_MEDIA", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  pending.set(ctx.from.id, { type: "welcome_media" });
  return ctx.reply(
    "🖼️ Envía la multimedia CON el texto/caption que quieras usar.\n\nEl caption conservará el formato de Telegram y admite: {mencion} {nombre} {username} {userid}.",
    Markup.inlineKeyboard([[Markup.button.callback("❌ Cancelar", "W_MENU")]])
  );
});

bot.action("W_BUTTONS", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const buttons = db.getWelcomeButtons();
  const lines = buttons.length ? buttons.map((b, i) => (i + 1) + ". " + b.text + (b.url ? " → " + b.url : "") + (b.style ? " [" + b.style + "]" : "")).join("\n") : "No hay botones configurados.";
  return ctx.reply(
    "🔘 BOTONES DE BIENVENIDA\n\n" + lines + "\n\nFormato:\n#p Texto | https://ejemplo.com\n#r Texto | https://ejemplo.com\n#g Texto | https://ejemplo.com\n\n#p azul • #r rojo • #g verde",
    Markup.inlineKeyboard([
      [Markup.button.callback("➕ Agregar botón", "W_BTN_ADD")],
      [Markup.button.callback("🗑️ Borrar todos", "W_BTN_CLEAR")],
      [Markup.button.callback("🔙 Volver", "W_MENU")]
    ])
  );
});
bot.action("W_BTN_ADD", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  pending.set(ctx.from.id, { type: "welcome_button" });
  return ctx.reply("🔘 Envía:\n#p Texto | https://ejemplo.com\n\n#p = primary azul\n#r = danger rojo\n#g = success verde");
});
bot.action("W_BTN_CLEAR", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  db.setWelcomeButtons([]);
  return ctx.reply("✅ Botones eliminados.", welcomeMenu());
});
bot.action("W_VARS", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  return ctx.reply("🧩 VARIABLES\n\n{mencion} → mención clicable del usuario\n{nombre} → nombre completo\n{username} → @username\n{userid} → ID de Telegram");
});
bot.action("W_PREVIEW", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const fakeUser = ctx.from;
  const stored = db.getWelcomeSource();
  if (stored && await sendStoredSource(ctx, stored, fakeUser, db.getWelcomeButtons())) return ctx.reply("👆 Vista previa actual.", welcomeMenu());
  const legacy = db.getWelcome();
  const source = typeof legacy === "string" ? { text: legacy, entities: [] } : (legacy || defaultWelcome());
  await ctx.reply(formatMessageHtml(source.text, source.entities || [], fakeUser), { parse_mode: "HTML", ...welcomeKeyboard() });
  return ctx.reply("👆 Vista previa actual.", welcomeMenu());
});
bot.action("W_DELETE", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  db.clearWelcome();
  pending.delete(ctx.from.id);
  return ctx.reply("🗑️ Bienvenida eliminada. Se usará la predeterminada.", welcomeMenu());
});

bot.action("QR_MENU", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  return ctx.editMessageText("⚡ RESPUESTAS RÁPIDAS\n\nCrea una palabra o comando y luego configura su contenido desde un submenú.", Markup.inlineKeyboard([
    [Markup.button.callback("➕ Crear palabra/comando", "QR_ADD")],
    [Markup.button.callback("📋 Mis respuestas", "QR_LIST")],
    [Markup.button.callback("🗑️ Eliminar", "QR_DELETE")],
    [Markup.button.callback("🔙 Volver", "W_MENU")]
  ]));
});
bot.action("QR_ADD", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  pending.set(ctx.from.id, { type: "quick_command" });
  return ctx.reply("1️⃣ Escribe la palabra o comando que activará la respuesta.\n\nEjemplos: contacto  o  /contacto");
});
bot.action("QR_LIST", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const items = Object.entries(db.getQuickResponses());
  if (!items.length) return ctx.reply("📋 No hay respuestas rápidas.", quickMenu());
  const text = items.map(([cmd, v]) => {
    const parts = [];
    if (v.textSource || v.text) parts.push("texto");
    if (v.mediaSource || v.source) parts.push("multimedia");
    if (v.buttons?.length) parts.push(v.buttons.length + " botón(es)");
    return "• " + (cmd.startsWith("/") ? cmd : "/" + cmd) + " — " + (parts.join(" + ") || "vacía");
  }).join("\n");
  return ctx.reply("📋 RESPUESTAS RÁPIDAS\n\n" + text, Markup.inlineKeyboard([
    [Markup.button.callback("➕ Crear otra", "QR_ADD")],
    [Markup.button.callback("🔙 Volver", "QR_MENU")]
  ]));
});
bot.action("QR_DELETE", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  if (!Object.keys(db.getQuickResponses()).length) return ctx.reply("No hay respuestas para eliminar.", quickMenu());
  pending.set(ctx.from.id, { type: "quick_delete" });
  return ctx.reply("🗑️ Escribe la palabra/comando que quieres eliminar.");
});

bot.action("QR_CONFIG", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  return ctx.editMessageText("⚡ CONFIGURAR: " + p.command + "\n\nSelecciona qué quieres agregar o modificar:", quickMenu(p.command));
});
bot.action("QR_TEXT", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  pending.set(ctx.from.id, { ...p, type: "quick_text" });
  return ctx.reply(
    "Envía UN mensaje exactamente como quieres que lo reciba el usuario.\n\n" +
    "✅ Formato nativo de Telegram\n" +
    "🔥 ARTÍCULOS / BLOQUES DESPLEGABLES\n" +
    "🔗 Enlaces y citas\n" +
    "🙈 Spoilers\n" +
    "💻 Código\n" +
    "📋 Listas\n" +
    "😀 Emojis personalizados\n\n" +
    "Variables: {mencion} {nombre} {username} {userid} {premium} {idioma} {registro} {biografia} {estado} {timezone}",
  );
});
bot.action("QR_MEDIA", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  pending.set(ctx.from.id, { ...p, type: "quick_media" });
  return ctx.reply("🖼️ Envía la multimedia CON su caption/texto. El caption conservará el formato de Telegram y acepta {mencion}, {nombre}, {username} y {userid}.");
});
bot.action("QR_BUTTONS", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  return ctx.reply("🔘 BOTONES STYLE PARA " + p.command, quickButtonMenu());
});
bot.action("QR_BTN_ADD", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  pending.set(ctx.from.id, { ...p, type: "quick_button" });
  return ctx.reply("🔘 Envía:\n#p Texto | https://ejemplo.com\n#r Texto | https://ejemplo.com\n#g Texto | https://ejemplo.com");
});
bot.action("QR_BTN_CLEAR", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  db.setQuickResponse(p.command, { buttons: [] });
  return ctx.reply("✅ Botones eliminados.", quickButtonMenu());
});
bot.action("QR_PREVIEW", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  const quick = db.getQuickResponse(p.command);
  if (!quick) return ctx.reply("❌ No existe esa respuesta.");
  const source = quick.mediaSource || quick.source;
  if (source && await sendStoredSource(ctx, source, ctx.from, quick.buttons || [])) return;
  const textSource = quick.textSource || (quick.text ? { text: quick.text, entities: [] } : null);
  if (textSource) await ctx.reply(formatMessageHtml(textSource.text, textSource.entities || [], ctx.from), { parse_mode: "HTML", ...Markup.inlineKeyboard((quick.buttons || []).map((b) => [styleButton(b.text, b.url, b.callback, b.style)])) });
  else await ctx.reply("⚠️ La respuesta aún no tiene contenido.");
});
bot.action("QR_DONE", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Solo administradores.", { show_alert: true });
  await ctx.answerCbQuery();
  const p = pending.get(ctx.from.id);
  if (!p?.command) return ctx.reply("❌ No hay una respuesta en edición.");
  pending.delete(ctx.from.id);
  return ctx.reply("✅ Respuesta " + p.command + " guardada.", quickMenu());
});

bot.command("ban", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Solo administradores.");
  const id = Number((ctx.message?.text || "").split(/\s+/)[1]);
  if (!id) return ctx.reply("Uso: /ban ID");
  db.ban(id); return ctx.reply("🚫 Usuario bloqueado.");
});
bot.command("unban", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Solo administradores.");
  const id = Number((ctx.message?.text || "").split(/\s+/)[1]);
  if (!id) return ctx.reply("Uso: /unban ID");
  db.unban(id); return ctx.reply("✅ Usuario desbloqueado.");
});

bot.on("message", async (ctx, next) => {
  if (ctx.chat.type === "private" && ctx.from && db.isBanned(ctx.from.id)) {
    return ctx.reply("🚫 Tu acceso a APORTES-BOT está bloqueado.");
  }

  const p = pending.get(ctx.from?.id);

  if (p && isAdmin(ctx.from.id) && ctx.chat.type === "private") {
    if (p.type === "command_text" && (ctx.message.text !== undefined || ctx.message.caption !== undefined || ctx.message.rich_message !== undefined)) {
      const source = sourceFromMessage(ctx);
      if (source.media && !source.richMessage) return ctx.reply("❌ Este apartado es para texto. Para multimedia usa 👋 Bienvenida o ⚡ Respuestas rápidas.");
      db.setCommandText(p.command, {
        text: source.text,
        entities: source.entities,
        chatId: source.chatId,
        messageId: source.messageId,
        richMessage: source.richMessage || null
      });
      pending.delete(ctx.from.id);
      return ctx.reply(
        "✅ /" + p.command + " actualizado. Se conservará el formato de Telegram, incluidos ARTÍCULOS / BLOQUES DESPLEGABLES.",
        commandTextMenu()
      );
    }

    if (p.type === "registration_template" && (ctx.message.text !== undefined || ctx.message.caption !== undefined)) {
      const source = sourceFromMessage(ctx);
      if (source.media) return ctx.reply("❌ La plantilla es de texto. La foto de perfil se agrega automáticamente al enviar la tarjeta.");
      db.setRegistrationTemplate({
        text: source.text,
        entities: source.entities
      });
      pending.delete(ctx.from.id);
      return ctx.reply("✅ Plantilla de usuario guardada. Se aplicará automáticamente a las nuevas tarjetas y se actualizará en las existentes.", registrationMenu());
    }

    if (p.type === "welcome_text" && (ctx.message.text !== undefined || ctx.message.caption !== undefined || ctx.message.rich_message !== undefined)) {
      const source = sourceFromMessage(ctx);
      if (source.media && !source.richMessage) return ctx.reply("❌ Para texto usa solo un mensaje de texto. Para multimedia + texto usa 🖼️ Multimedia.");
      db.setWelcome({ text: source.text, entities: source.entities, richMessage: source.richMessage || null });
      db.setWelcomeSource({ ...source, media: false });
      pending.delete(ctx.from.id);
      return ctx.reply("✅ Bienvenida de texto guardada.", welcomeMenu());
    }

    if (p.type === "welcome_media" && !ctx.message.text?.startsWith("/")) {
      const source = sourceFromMessage(ctx);
      if (!source.media) return ctx.reply("❌ Envía una multimedia con su texto/caption.");
      db.setWelcomeSource(source);
      db.setWelcome(null);
      pending.delete(ctx.from.id);
      return ctx.reply("✅ Bienvenida multimedia + texto guardada.", welcomeMenu());
    }

    if (p.type === "welcome_button" && ctx.message.text) {
      const parts = ctx.message.text.split("|").map((x) => x.trim());
      if (parts.length < 2 || !parts[0] || !/^https?:\/\//i.test(parts[1])) return ctx.reply("❌ Usa: #p Texto | https://ejemplo.com");
      let label = parts[0], style;
      const match = label.match(/^#([prg])\s+/i);
      if (match) { style = ({p:"primary",r:"danger",g:"success"})[match[1].toLowerCase()]; label = label.replace(/^#[prg]\s+/i,"").trim(); }
      const buttons = db.getWelcomeButtons();
      buttons.push({ text: label, url: parts[1], style });
      db.setWelcomeButtons(buttons);
      pending.delete(ctx.from.id);
      return ctx.reply("✅ Botón agregado.", welcomeMenu());
    }

    if (p.type === "quick_command" && ctx.message.text) {
      let command = ctx.message.text.trim().replace(/^\//, "").toLowerCase();
      if (!/^[a-z0-9_]{2,32}$/.test(command)) return ctx.reply("❌ Nombre inválido. Usa 2-32 caracteres: letras, números y _.");
      if (["start","help","info","status","cancel","admin","setwelcome","ban","unban"].includes(command)) return ctx.reply("❌ Ese comando está reservado.");
      db.setQuickResponse(command, { textSource: null, mediaSource: null, buttons: [] });
      pending.set(ctx.from.id, { type: "quick_config", command });
      return ctx.reply("2️⃣ Respuesta " + command + " creada. Ahora elige qué configurar:", quickMenu(command));
    }

    if (p.type === "quick_text" && (ctx.message.text !== undefined || ctx.message.caption !== undefined || ctx.message.rich_message !== undefined)) {
      const source = sourceFromMessage(ctx);
      if (source.media && !source.richMessage) return ctx.reply("❌ Aquí usa solo texto. Para multimedia usa 🖼️ Multimedia + texto.");
      db.setQuickResponse(p.command, { textSource: { text: source.text, entities: source.entities, richMessage: source.richMessage || null, chatId: source.chatId, messageId: source.messageId } });
      pending.set(ctx.from.id, { type: "quick_config", command: p.command });
      return ctx.reply("✅ Texto guardado.", quickMenu(p.command));
    }

    if (p.type === "quick_media" && !ctx.message.text?.startsWith("/")) {
      const source = sourceFromMessage(ctx);
      if (!source.media) return ctx.reply("❌ Envía una multimedia con caption/texto.");
      db.setQuickResponse(p.command, { mediaSource: source });
      pending.set(ctx.from.id, { type: "quick_config", command: p.command });
      return ctx.reply("✅ Multimedia + texto guardados.", quickMenu(p.command));
    }

    if (p.type === "quick_button" && ctx.message.text) {
      const parts = ctx.message.text.split("|").map((x) => x.trim());
      if (parts.length < 2 || !parts[0] || !/^https?:\/\//i.test(parts[1])) return ctx.reply("❌ Usa: #p Texto | https://ejemplo.com");
      let label = parts[0], style;
      const match = label.match(/^#([prg])\s+/i);
      if (match) { style = ({p:"primary",r:"danger",g:"success"})[match[1].toLowerCase()]; label = label.replace(/^#[prg]\s+/i,"").trim(); }
      const buttons = db.getQuickResponse(p.command)?.buttons || [];
      buttons.push({ text: label, url: parts[1], style });
      db.setQuickResponse(p.command, { buttons });
      pending.set(ctx.from.id, { type: "quick_config", command: p.command });
      return ctx.reply("✅ Botón agregado.", quickButtonMenu());
    }

    if (p.type === "quick_delete" && ctx.message.text) {
      const command = ctx.message.text.trim().replace(/^\//, "").toLowerCase();
      if (!db.getQuickResponse(command)) return ctx.reply("❌ Esa respuesta no existe.");
      db.deleteQuickResponse(command);
      pending.delete(ctx.from.id);
      return ctx.reply("🗑️ Eliminada.", quickMenu());
    }
  }

  if (ctx.chat.type === "private") {
    const raw = ctx.message.text?.trim();
    if (raw?.startsWith("/")) {
      const command = raw.split(/\s+/)[0].slice(1).split("@")[0].toLowerCase();
      const quick = db.getQuickResponse(command);
      if (quick) {
        const source = quick.mediaSource || quick.source;
        if (source && await sendStoredSource(ctx, source, ctx.from, quick.buttons || [])) return;
        const textSource = quick.textSource || (quick.text ? { text: quick.text, entities: [] } : null);
        if (textSource) return ctx.reply(formatMessageHtml(textSource.text, textSource.entities || [], ctx.from), { parse_mode: "HTML", ...Markup.inlineKeyboard(quick.buttons || []) });
      }
      return;
    }

    const word = raw?.toLowerCase();
    if (word) {
      const quick = db.getQuickResponse(word);
      if (quick) {
        const source = quick.mediaSource || quick.source;
        if (source && await sendStoredSource(ctx, source, ctx.from, quick.buttons || [])) return;
        const textSource = quick.textSource || (quick.text ? { text: quick.text, entities: [] } : null);
        if (textSource) return ctx.reply(formatMessageHtml(textSource.text, textSource.entities || [], ctx.from), { parse_mode: "HTML", ...Markup.inlineKeyboard(quick.buttons || []) });
      }
    }

    const user = await ensure(ctx);
    if (!user) return;
    try {
      const delivered = await forwardUserMessage(ctx, user);
      if (delivered) {
        // Solo un mensaje REAL del usuario inicia la conversación.
        // Las respuestas del administrador no convierten un tema vacío en activo.
        if (!user.conversationStartedAt) user.conversationStartedAt = new Date().toISOString();
        user.hasConversation = true;
        db.setUser(user.userId, user);
      }
    } catch (error) {
      console.error("copy user:", error);
    }
    return;
  }

  if (Number(ctx.chat.id) !== STORE_CHAT_ID || !ctx.message.message_thread_id) return;
  if (ctx.message.text?.startsWith("/")) return;

  // La actividad del administrador NO convierte el tema en una conversación.
  // Solo se considera usado cuando el usuario envía un mensaje desde privado.
  const user = db.findByThread(ctx.message.message_thread_id);
  if (!user) return;
  try {
    await forwardTopicMessage(ctx, user);
  } catch (error) {
    console.error("copy admin:", error);
    const description = String(error?.description || error?.message || "").toLowerCase();
    const blocked = description.includes("bot was blocked by the user") ||
      description.includes("user is deactivated") ||
      description.includes("chat not found");
    if (blocked && !user.blocked) {
      db.markBlocked(user.userId, true);
      await ctx.telegram.sendMessage(
        STORE_CHAT_ID,
        "🚫 AVISO DE USUARIO\n\n👤 " + fullName(user) +
        "\n🆔 " + user.userId +
        "\n\nEl usuario bloqueó al bot o ya no está disponible.\n📊 Se contará en Estadísticas como: «Usuarios que bloquearon al bot».",
        { message_thread_id: user.threadId }
      ).catch(() => {});
    }
  }

  if (next) return next();
});

bot.catch((error) => console.error("Telegraf:", error));
bot.launch({ dropPendingUpdates: false }).then(() => console.log("🤖 APORTES-BOT iniciado."));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
