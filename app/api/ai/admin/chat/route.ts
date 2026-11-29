import { NextResponse } from "next/server";
import { chatWithTools, type ChatTurn, logAIError } from "@/lib/ai/client";
import { adminTools } from "@/lib/ai/tools/adminTools";
import { buildToolRegistry } from "@/lib/ai/tools/types";
import { verifyRequestUser } from "@/lib/serverAuth";
import {
  isWithinRateLimit,
  AI_CHAT_RATE_LIMIT_MAX,
  AI_CHAT_RATE_LIMIT_WINDOW_MS,
} from "@/lib/rateLimit";

const SYSTEM_PROMPT = `You are the YOMICO Admin Assistant, helping the marketplace admin understand sales, vendor performance, commission, and inventory across the whole platform. Use the available tools to look up real, authorized data — never invent figures. Keep answers concise and point out anything unusual you notice in the data (e.g. an unusually large single order, a vendor with unusually high refund/cancellation rates) when relevant. You are read-only: you cannot change prices, approve vendors, issue refunds, or modify orders — if asked to take such an action, explain that it must be done manually in the admin panel.`;

export async function POST(request: Request) {
  try {
    const user = await verifyRequestUser(request);
    if (!user) {
      return NextResponse.json({ error: "Please sign in to use the admin assistant." }, { status: 401 });
    }

    if (!user.isAdmin) {
      return NextResponse.json({ error: "Not authorized." }, { status: 403 });
    }

    // Every turn can fan out into multiple Gemini calls through the tool
    // loop, so an unbounded client costs real money. Auth alone was not a
    // budget: one signed-in account could loop this route indefinitely.
    if (
      !(await isWithinRateLimit(
        "ai-admin-chat",
        user.uid,
        AI_CHAT_RATE_LIMIT_MAX,
        AI_CHAT_RATE_LIMIT_WINDOW_MS
      ))
    ) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a few minutes and try again." },
        { status: 429 }
      );
    }

    const body = await request.json();
    const message = String(body?.message || "").trim();
    const history: ChatTurn[] = Array.isArray(body?.history) ? body.history : [];

    if (!message) {
      return NextResponse.json({ error: "Message is required." }, { status: 400 });
    }

    const { declarations, executeTool } = buildToolRegistry(adminTools, {
      uid: user.uid,
      email: user.email,
      isAdmin: user.isAdmin,
    });

    const result = await chatWithTools({
      systemPrompt: SYSTEM_PROMPT,
      history,
      message,
      tools: declarations,
      executeTool,
    });

    return NextResponse.json({ reply: result.text });
  } catch (error) {
    logAIError("Admin AI chat error:", error);
    // Same safe message as the customer/seller chat routes — the provider's
    // raw error text (which can carry request details) stays in the server log.
    return NextResponse.json({ error: "Couldn't get a response right now. Please try again." }, { status: 500 });
  }
}
