
const DISCORD_API = "https://discord.com/api/v10";
const VERSION = "DB-1.1";

const REWARDS = {
  daily: 86400000,
  weekly: 604800000,
  monthly: 2592000000,
  annually: 31536000000
};

const DEFAULTS = {
  daily: 10,
  weekly: 50,
  monthly: 250,
  annually: 2000
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function hexToBytes(hex) {
  if (
    typeof hex !== "string" ||
    !/^[0-9a-f]+$/i.test(hex) ||
    hex.length % 2 !== 0
  ) {
    throw new Error("Invalid hexadecimal value.");
  }

  return new Uint8Array(
    hex.match(/.{1,2}/g).map(byte => parseInt(byte, 16))
  );
}

async function verifyDiscord(request, body, publicKey) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");

  if (!signature || !timestamp || !publicKey) return false;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKey),
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

function reply(content) {
  return {
    type: 4,
    data: {
      content,
      flags: 64
    }
  };
}

// ------------------------------------
// DATABASE CONNECTION
// ------------------------------------

function getDatabase(env) {
  const id = env.DAILY_DB.idFromName("dailybot-main");
  return env.DAILY_DB.get(id);
}

async function db(env, action, data = {}) {
  const response = await getDatabase(env).fetch(
    "https://daily-db/" + action,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(result.error || "Database operation failed.");
  }

  return result;
}

// ------------------------------------
// SLASH COMMANDS
// ------------------------------------

function getCommands() {
  const commands = [];

  for (const type of Object.keys(REWARDS)) {
    commands.push({
      name: "set" + type,
      description: "Set the " + type + " reward amount.",
      options: [
        {
          name: "amount",
          description: "New reward amount",
          type: 3,
          required: true
        }
      ]
    });
  }

  commands.push({
    name: "claim",
    description: "Claim a reward.",
    options: [
      {
        name: "reward",
        description: "Select your reward",
        type: 3,
        required: true,
        choices: [
          { name: "Daily", value: "daily" },
          { name: "Weekly", value: "weekly" },
          { name: "Monthly", value: "monthly" },
          { name: "Annually", value: "annually" }
        ]
      }
    ]
  });

  return commands;
}

// ------------------------------------
// COMMAND REGISTRATION
// ------------------------------------

async function registerCommands(env) {
  const commands = getCommands();

  const response = await fetch(
    `${DISCORD_API}/applications/${env.DISCORD_APPLICATION_ID}/guilds/${env.GUILD_ID}/commands`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(commands)
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(JSON.stringify(result));
  }

  return result;
}

// ------------------------------------
// TIME FORMATTING
// ------------------------------------

function formatTime(milliseconds) {
  let seconds = Math.ceil(milliseconds / 1000);

  const days = Math.floor(seconds / 86400);
  seconds %= 86400;

  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;

  const minutes = Math.floor(seconds / 60);
  seconds %= 60;

  const parts = [];

  if (days) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);

  if (seconds || parts.length === 0) {
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  }

  if (parts.length === 1) return parts[0];

  return parts.slice(0, -1).join(", ") +
    " and " + parts[parts.length - 1];
}

// ------------------------------------
// TOKENBOT CREDIT API
// ------------------------------------

async function creditTokenBot(
  env,
  userId,
  amount,
  reward,
  idempotencyKey
) {
  if (!env.TOKENBOT || !env.TOKENBOT_API_KEY) {
    throw new Error("TokenBot Service Binding or API key is missing.");
  }

  let response;

  try {
    response = await env.TOKENBOT.fetch(
      "https://tokenbot/api/credit",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${env.TOKENBOT_API_KEY}`,
          "Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify({
          user_id: userId,
          amount,
          reason: `${reward} reward from DailyBot`,
          source: "DailyBot",
          idempotency_key: idempotencyKey
        })
      }
    );
  } catch (error) {
    console.error(
      "[TokenBot API] Service Binding failed:",
      error.message
    );

    throw error;
  }

  const responseText = await response.text();

  console.log("[TokenBot API] HTTP Status:", response.status);
  console.log("[TokenBot API] Response:", responseText);

  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    throw new Error("TokenBot returned invalid JSON.");
  }

  if (
    !response.ok ||
    result.ok === false ||
    result.success === false
  ) {
    throw new Error(
      result.error || "TokenBot could not credit the reward."
    );
  }

  return result;
}

// ------------------------------------
// COMMAND HANDLER
// ------------------------------------

async function handleCommand(interaction, env) {
  const command = interaction.data.name;

  const userId = interaction.member?.user?.id ||
    interaction.user?.id;

  const roles = interaction.member?.roles || [];
  const isHandler = roles.includes(env.TOKEN_HANDLER_ROLE_ID);

  // SET REWARDS

  if (command.startsWith("set")) {
    if (!isHandler) {
      return reply("You don't have permission to use this command.");
    }

    const reward = command.slice(3);
    const rawAmount = interaction.data.options?.[0]?.value;
    const amount = Number(rawAmount);

    if (
      typeof rawAmount !== "string" ||
      rawAmount.trim() === "" ||
      !Number.isFinite(amount) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      return reply(
        "Not a number value. Set to a real number value."
      );
    }

    await db(env, "set", { reward, amount });

    return reply(
      `The ${reward} reward has been updated to ${amount.toLocaleString()} tokens.`
    );
  }

  // CLAIM REWARDS

  if (command === "claim") {
    const reward = interaction.data.options?.[0]?.value;

    if (!Object.hasOwn(REWARDS, reward)) {
      return reply("Invalid reward selection.");
    }

    const config = await db(env, "config");
    const amount = config.rewards[reward];

    const now = Date.now();

    const reservation = await db(env, "reserve", {
      userId,
      reward,
      now,
      cooldown: REWARDS[reward]
    });

    if (reservation.status === "cooldown") {
      return reply(
        "This reward has already been claimed. Please try again after " +
        formatTime(reservation.remaining) + "."
      );
    }

    if (reservation.status === "pending") {
      return reply(
        "Your reward is currently being processed. Please try again shortly."
      );
    }

    try {
      await creditTokenBot(
        env,
        userId,
        amount,
        reward,
        reservation.idempotencyKey
      );

      await db(env, "commit", {
        userId,
        reward,
        idempotencyKey: reservation.idempotencyKey,
        claimedAt: Date.now()
      });

      return reply(
        `Successfully claimed your ${reward} reward of ${amount.toLocaleString()} tokens!`
      );

    } catch (error) {
      console.error(
        "[CLAIM ERROR]",
        error.message,
        error.stack
      );

      // Keep the reservation.
      // A retry will reuse the same idempotency key.
      // This prevents accidental duplicate credits.

      return reply(
        "Your reward could not be confirmed yet. Please try again shortly."
      );
    }
  }

  return reply("Unknown command.");
}

// ------------------------------------
// MAIN WORKER
// ------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // HEALTH CHECK

    if (url.pathname === "/health") {
      return json({
        status: "online",
        version: VERSION,
        message: "DailyBot is running!"
      });
    }

    // VERSION CHECK

    if (url.pathname === "/version") {
      return json({
        version: VERSION,
        commands: getCommands().map(command => command.name),
        commandCount: getCommands().length
      });
    }

    // REGISTER COMMANDS

    if (url.pathname === "/register") {
      if (request.method !== "POST") {
        return json({ error: "POST required." }, 405);
      }

      if (
        !env.SETUP_SECRET ||
        request.headers.get("Authorization") !==
        `Bearer ${env.SETUP_SECRET}`
      ) {
        return json({ error: "Unauthorized." }, 401);
      }

      try {
        const commands = await registerCommands(env);

        return json({
          status: "success",
          version: VERSION,
          registered: commands.length,
          commands: commands.map(command => command.name)
        });

      } catch (error) {
        console.error("[REGISTER ERROR]", error.message);

        return json({
          error: error.message
        }, 500);
      }
    }

    // DISCORD INTERACTIONS

    if (url.pathname !== "/interactions") {
      return json({ error: "Not found." }, 404);
    }

    if (request.method !== "POST") {
      return json({ error: "POST required." }, 405);
    }

    const body = await request.text();

    const valid = await verifyDiscord(
      request,
      body,
      env.DISCORD_PUBLIC_KEY
    );

    if (!valid) {
      return json({
        error: "Invalid Discord signature."
      }, 401);
    }

    let interaction;

    try {
      interaction = JSON.parse(body);
    } catch {
      return json({ error: "Invalid JSON." }, 400);
    }

    // DISCORD PING

    if (interaction.type === 1) {
      return json({ type: 1 });
    }

    // APPLICATION COMMAND

    if (interaction.type === 2) {
      try {
        return json(
          await handleCommand(interaction, env)
        );

      } catch (error) {
        console.error(
          "[INTERACTION ERROR]",
          error.message,
          error.stack
        );

        return json(
          reply("An unexpected error occurred. Please try again.")
        );
      }
    }

    return json({
      error: "Unsupported interaction."
    }, 400);
  }
};

// ------------------------------------
// DAILY DATABASE
// ------------------------------------

export class DailyDatabase {
  constructor(state, env) {
    this.state = state;
    this.env = env;

    this.sql = state.storage.sql;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        reward TEXT PRIMARY KEY,
        amount INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS claims (
        user_id TEXT NOT NULL,
        reward TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, reward)
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending (
        user_id TEXT NOT NULL,
        reward TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, reward)
      )
    `);

    for (const [reward, amount] of Object.entries(DEFAULTS)) {
      this.sql.exec(
        `INSERT OR IGNORE INTO settings (reward, amount) VALUES (?, ?)`,
        reward,
        amount
      );
    }
  }

  async fetch(request) {
    const action = new URL(request.url).pathname.slice(1);
    const data = await request.json();

    try {
      // GET CONFIGURATION

      if (action === "config") {
        const rewards = {};

        for (const row of this.sql.exec(
          "SELECT reward, amount FROM settings"
        )) {
          rewards[row.reward] = row.amount;
        }

        return json({
          ok: true,
          rewards
        });
      }

      // SET REWARD

      if (action === "set") {
        if (!Object.hasOwn(DEFAULTS, data.reward)) {
          return json({
            ok: false,
            error: "Invalid reward."
          }, 400);
        }

        if (
          !Number.isSafeInteger(data.amount) ||
          data.amount <= 0
        ) {
          return json({
            ok: false,
            error: "Invalid reward amount."
          }, 400);
        }

        this.sql.exec(
          "UPDATE settings SET amount = ? WHERE reward = ?",
          data.amount,
          data.reward
        );

        return json({ ok: true });
      }

      // RESERVE CLAIM

      if (action === "reserve") {
        const { userId, reward, now, cooldown } = data;

        const last = [...this.sql.exec(
          `SELECT claimed_at FROM claims
           WHERE user_id = ? AND reward = ?`,
          userId,
          reward
        )][0];

        if (last) {
          const remaining = cooldown - (now - last.claimed_at);

          if (remaining > 0) {
            return json({
              ok: true,
              status: "cooldown",
              remaining
            });
          }
        }

        const existing = [...this.sql.exec(
          `SELECT idempotency_key, started_at FROM pending
           WHERE user_id = ? AND reward = ?`,
          userId,
          reward
        )][0];

        if (existing && now - existing.started_at < 120000) {
          return json({
            ok: true,
            status: "pending"
          });
        }

        // Reuse the previous key after a timeout.
        // This protects against duplicate credits.

        const idempotencyKey = existing
          ? existing.idempotency_key
          : crypto.randomUUID();

        this.sql.exec(
          `INSERT OR REPLACE INTO pending
           (user_id, reward, idempotency_key, started_at)
           VALUES (?, ?, ?, ?)`,
          userId,
          reward,
          idempotencyKey,
          now
        );

        return json({
          ok: true,
          status: "reserved",
          idempotencyKey
        });
      }

      // COMMIT CLAIM

      if (action === "commit") {
        const pending = [...this.sql.exec(
          `SELECT idempotency_key FROM pending
           WHERE user_id = ? AND reward = ?`,
          data.userId,
          data.reward
        )][0];

        if (
          !pending ||
          pending.idempotency_key !== data.idempotencyKey
        ) {
          return json({
            ok: false,
            error: "Claim reservation expired."
          }, 409);
        }

        this.sql.exec(
          `INSERT OR REPLACE INTO claims
           (user_id, reward, claimed_at)
           VALUES (?, ?, ?)`,
          data.userId,
          data.reward,
          data.claimedAt
        );

        this.sql.exec(
          `DELETE FROM pending
           WHERE user_id = ? AND reward = ?`,
          data.userId,
          data.reward
        );

        return json({ ok: true });
      }

      // RELEASE CLAIM

      if (action === "release") {
        this.sql.exec(
          `DELETE FROM pending
           WHERE user_id = ? AND reward = ? AND idempotency_key = ?`,
          data.userId,
          data.reward,
          data.idempotencyKey
        );

        return json({ ok: true });
      }

      return json({
        ok: false,
        error: "Unknown database action."
      }, 404);

    } catch (error) {
      console.error(
        "[DATABASE ERROR]",
        error.message,
        error.stack
      );

      return json({
        ok: false,
        error: error.message
      }, 500);
    }
  }
}
