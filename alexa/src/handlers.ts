import type { HandlerInput, RequestHandler } from "ask-sdk-core";
import type { Response } from "ask-sdk-model";
import { getBaby, getBabyId, getBabyName, insertEntry, updateEntry, findActiveEntry, getLastEntry } from "./supabase.js";
import { bottleMl, normalizeNappyType, normalizeSide, spokenNappyType, spokenSide } from "./normalize.js";
import { escapeSsml } from "./ssml.js";
import { addPause, minutesAgo, sleepResult, spokenDuration, spokenTime } from "./time.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slot(input: HandlerInput, name: string): string | undefined {
  const req = input.requestEnvelope.request;
  if (req.type !== "IntentRequest") return undefined;
  const s = req.intent?.slots?.[name];
  // Check entity resolution first (for synonyms like diaper→nappy, pee→wee)
  const resolutions = s?.resolutions?.resolutionsPerAuthority;
  if (resolutions?.length) {
    const match = resolutions[0]?.values?.[0]?.value;
    if (match) return match.name;
  }
  return s?.value;
}

// ---------------------------------------------------------------------------
// Sleep
// ---------------------------------------------------------------------------

export const StartSleepHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "StartSleepIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const active = await findActiveEntry(babyId, "sleep");
    if (active) {
      const startStr = active.data.start as string;
      return input.responseBuilder
        .speak(`Sleep timer is already running since ${spokenTime(startStr)}.`)
        .getResponse();
    }
    const now = new Date().toISOString();
    await insertEntry(babyId, "sleep", {
      type: "sleep",
      start: now,
      end: null,
      durationMinutes: null,
      source: "timer",
      isActive: true,
      notes: "Alexa",
    }, { startAt: now });
    return input.responseBuilder
      .speak(`Started sleep timer at ${spokenTime(now)}.`)
      .reprompt("Say stop sleep when the baby wakes up.")
      .getResponse();
  },
};

export const StopSleepHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "StopSleepIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const active = await findActiveEntry(babyId, "sleep");
    if (!active) {
      return input.responseBuilder
        .speak("No sleep timer is running. Say start sleep to begin.")
        .reprompt("Say start sleep to begin tracking sleep.")
        .getResponse();
    }
    const start = active.data.start as string;
    const { pausedAt, pausedMs, ...entry } = active.data;
    const { end, seconds: durationSeconds } = sleepResult(start, new Date(), pausedAt, pausedMs);
    const durationMinutes = Math.round(durationSeconds / 60);
    await updateEntry(active.id, {
      ...entry,
      source: "timer", // timers started by older versions have "alexa", which the apps cannot read
      end,
      durationMinutes,
      isActive: false,
    }, { endAt: end });
    return input.responseBuilder
      .speak(`Logged sleep from ${spokenTime(start)} to ${spokenTime(end)}, ${spokenDuration(durationSeconds)}.`)
      .getResponse();
  },
};

// Pauses are saved in the active entry: pausedAt while paused, and pausedMs as the total of
// finished pauses. Stopping the timer removes both.
export const PauseSleepHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "PauseSleepIntent";
  },
  async handle(input) {
    const active = await findActiveEntry(await getBabyId(), "sleep");
    if (!active) {
      return input.responseBuilder.speak("No sleep timer is running.").getResponse();
    }
    if (typeof active.data.pausedAt === "string") {
      return input.responseBuilder
        .speak("Sleep timer is already paused. Say resume sleep when ready.")
        .reprompt("Say resume sleep to continue.")
        .getResponse();
    }
    await updateEntry(active.id, { ...active.data, pausedAt: new Date().toISOString() });
    return input.responseBuilder
      .speak("Sleep timer paused. Say resume sleep when ready.")
      .reprompt("Say resume sleep to continue.")
      .getResponse();
  },
};

export const ResumeSleepHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "ResumeSleepIntent";
  },
  async handle(input) {
    const active = await findActiveEntry(await getBabyId(), "sleep");
    if (typeof active?.data.pausedAt !== "string") {
      return input.responseBuilder.speak("Sleep timer is not paused.").getResponse();
    }
    const { pausedAt, ...entry } = active.data;
    await updateEntry(active.id, { ...entry, pausedMs: addPause(entry.pausedMs, pausedAt as string, new Date()) });
    return input.responseBuilder
      .speak("Sleep timer resumed.")
      .reprompt("Say stop sleep when the baby wakes up.")
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Nappy (diaper)
// ---------------------------------------------------------------------------

export const LogNappyHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LogNappyIntent";
  },
  async handle(input) {
    const type = normalizeNappyType(slot(input, "nappyType"));
    const spoken = spokenNappyType(type);
    const { id: babyId, name } = await getBaby();
    const now = new Date().toISOString();

    await insertEntry(babyId, "nappy", {
      type,
      timestamp: now,
      source: "manual",
      notes: "Alexa",
    });
    return input.responseBuilder
      .speak(`Logged ${spoken} nappy for ${escapeSsml(name)}.`)
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Feed — Nursing
// ---------------------------------------------------------------------------

export const StartNursingHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "StartNursingIntent";
  },
  async handle(input) {
    const side = normalizeSide(slot(input, "side"));
    const babyId = await getBabyId();
    const active = await findActiveEntry(babyId, "feed");
    if (active) {
      return input.responseBuilder
        .speak(`Nursing is already being tracked since ${spokenTime(active.data.timestamp as string)}.`)
        .getResponse();
    }
    const now = new Date().toISOString();
    await insertEntry(babyId, "feed", {
      type: "Breastfeeding",
      timestamp: now,
      duration: null,
      amount: null,
      side,
      source: "timer",
      isActive: true,
      notes: "Alexa",
    });
    return input.responseBuilder
      .speak(`Started nursing on ${spokenSide(side)} at ${spokenTime(now)}.`)
      .reprompt("Say switch sides, or stop nursing when finished.")
      .getResponse();
  },
};

export const SwitchSidesHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "SwitchSidesIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const active = await findActiveEntry(babyId, "feed");
    if (!active) {
      return input.responseBuilder.speak("No nursing session is active.").getResponse();
    }
    const current = normalizeSide(active.data.side as string | undefined);
    if (current === "Both") {
      return input.responseBuilder
        .speak("This feed is already set to both sides.")
        .reprompt("Say stop nursing when finished.")
        .getResponse();
    }
    const newSide = current === "Left" ? "Right" : "Left";
    await updateEntry(active.id, { ...active.data, side: newSide });
    return input.responseBuilder
      .speak(`Switched to ${newSide.toLowerCase()} side.`)
      .reprompt("Say stop nursing when finished.")
      .getResponse();
  },
};

export const StopNursingHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "StopNursingIntent";
  },
  async handle(input) {
    const { id: babyId, name } = await getBaby();
    const active = await findActiveEntry(babyId, "feed");
    if (!active) {
      return input.responseBuilder.speak("No nursing session is active.").getResponse();
    }
    const start = active.data.timestamp as string;
    const side = normalizeSide(active.data.side as string | undefined);
    const end = new Date().toISOString();
    const durationSeconds = Math.max(0, (new Date(end).getTime() - new Date(start).getTime()) / 1000);
    await updateEntry(active.id, {
      ...active.data,
      source: "timer", // timers started by older versions have "alexa"
      duration: Math.round(durationSeconds),
      isActive: false,
    });
    return input.responseBuilder
      .speak(`Logged ${spokenDuration(durationSeconds)} breastfeed on ${spokenSide(side)} for ${escapeSsml(name)}.`)
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Feed — Bottle
// ---------------------------------------------------------------------------

export const LogBottleHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LogBottleIntent";
  },
  async handle(input) {
    const amountMl = bottleMl(slot(input, "amount"), slot(input, "unit"));
    if (amountMl === null) {
      return input.responseBuilder
        .speak("Sorry, I didn't catch the amount. Try saying log a 120 ml bottle.")
        .reprompt("Try saying log a 120 ml bottle.")
        .getResponse();
    }

    const { id: babyId, name } = await getBaby();
    const now = new Date().toISOString();

    await insertEntry(babyId, "feed", {
      type: "Bottle",
      amount: amountMl ?? null,
      timestamp: now,
      duration: null,
      side: null,
      source: "manual",
      notes: "Alexa",
    });
    const amountPhrase = amountMl ? `${amountMl} ml bottle` : "bottle feed";
    return input.responseBuilder
      .speak(`Logged ${amountPhrase} for ${escapeSsml(name)}.`)
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Feed — Solids
// ---------------------------------------------------------------------------

export const LogSolidsHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LogSolidsIntent";
  },
  async handle(input) {
    const food = slot(input, "food") ?? "solids";
    const { id: babyId, name } = await getBaby();
    const now = new Date().toISOString();

    await insertEntry(babyId, "feed", {
      type: "Solids",
      amount: null,
      duration: null,
      side: null,
      timestamp: now,
      source: "manual",
      notes: `Alexa: ${food}`,
    });
    return input.responseBuilder
      .speak(`Logged ${escapeSsml(food)} for ${escapeSsml(name)}.`)
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Queries — last entry
// ---------------------------------------------------------------------------

export const LastSleepHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LastSleepIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const entry = await getLastEntry(babyId, "sleep");
    if (!entry) return input.responseBuilder.speak("No sleep entries found.").getResponse();
    const ts = (entry._timestamp ?? entry.startTime ?? entry.timestamp) as string;
    return input.responseBuilder
      .speak(`Last sleep was ${minutesAgo(ts)}, at ${spokenTime(ts)}.`)
      .getResponse();
  },
};

export const LastFeedHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LastFeedIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const entry = await getLastEntry(babyId, "feed");
    if (!entry) return input.responseBuilder.speak("No feed entries found.").getResponse();
    const ts = (entry._timestamp ?? entry.timestamp) as string;
    const feedType = (entry.type as string) ?? "feed";
    return input.responseBuilder
      .speak(`Last ${escapeSsml(feedType)} was ${minutesAgo(ts)}, at ${spokenTime(ts)}.`)
      .getResponse();
  },
};

export const LastNappyHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "LastNappyIntent";
  },
  async handle(input) {
    const babyId = await getBabyId();
    const entry = await getLastEntry(babyId, "nappy");
    if (!entry) return input.responseBuilder.speak("No nappy entries found.").getResponse();
    const ts = (entry._timestamp ?? entry.timestamp) as string;
    const nappyType = spokenNappyType(normalizeNappyType(entry.type as string | undefined));
    return input.responseBuilder
      .speak(`Last nappy was ${nappyType}, ${minutesAgo(ts)}.`)
      .getResponse();
  },
};

// ---------------------------------------------------------------------------
// Built-in intents
// ---------------------------------------------------------------------------

export const LaunchHandler: RequestHandler = {
  canHandle(input) {
    return input.requestEnvelope.request.type === "LaunchRequest";
  },
  async handle(input) {
    const name = await getBabyName();
    return input.responseBuilder
      .speak(
        `Welcome to Nestling. I can track sleep, feeds, and nappies for ${escapeSsml(name)}. What would you like to do?`,
      )
      .reprompt("Say start sleep, log a nappy, or ask for the last feeding.")
      .getResponse();
  },
};

export const HelpHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "AMAZON.HelpIntent";
  },
  handle(input) {
    return input.responseBuilder
      .speak(
        "You can say things like: start sleep, stop sleep, log a wet nappy, " +
          "log a poo nappy, start nursing, log a 120 ml bottle, " +
          "or ask for the last sleep, last feed, or last nappy.",
      )
      .reprompt("What would you like to do?")
      .getResponse();
  },
};

export const CancelStopHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return (
      req.type === "IntentRequest" &&
      (req.intent.name === "AMAZON.CancelIntent" || req.intent.name === "AMAZON.StopIntent")
    );
  },
  handle(input) {
    return input.responseBuilder.speak("Goodbye!").withShouldEndSession(true).getResponse();
  },
};

export const FallbackHandler: RequestHandler = {
  canHandle(input) {
    const req = input.requestEnvelope.request;
    return req.type === "IntentRequest" && req.intent.name === "AMAZON.FallbackIntent";
  },
  handle(input) {
    return input.responseBuilder
      .speak("Sorry, I didn't understand that. Try saying start sleep or log a nappy.")
      .reprompt("What would you like to do?")
      .getResponse();
  },
};

export const SessionEndedHandler: RequestHandler = {
  canHandle(input) {
    return input.requestEnvelope.request.type === "SessionEndedRequest";
  },
  handle(input) {
    return input.responseBuilder.getResponse();
  },
};

export const ErrorHandler = {
  canHandle() {
    return true;
  },
  handle(input: HandlerInput, error: Error): Response {
    console.error("Error:", error.message);
    return input.responseBuilder
      .speak("Sorry, something went wrong. Please try again.")
      .reprompt("What would you like to do?")
      .getResponse();
  },
};
