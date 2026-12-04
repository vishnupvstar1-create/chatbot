import { streamText, convertToModelMessages, tool, stepCountIs } from 'ai';
import { createGroq } from '@ai-sdk/groq';
import { z } from 'zod';
import clientPromise from '@/lib/mongodb';
import { PORTFOLIO_SYSTEM_PROMPT } from '@/lib/portfolioContext';

const groq = createGroq({ apiKey: process.env.GROQ_API_KEY });

interface ChatDocument {
  chatId: string;
  messages: unknown[];
}

export async function POST(req: Request) {
  try {
    const { messages, chatId } = await req.json();
    const client = await clientPromise;
    const db = client.db('chatbot');
    const chatsCollection = db.collection<ChatDocument>('chats');
    const leadsCollection = db.collection('leads');

    const latestMessage = messages[messages.length - 1];
    if (latestMessage) {
      await chatsCollection.updateOne(
        { chatId },
        { $push: { messages: latestMessage } },
        { upsert: true }
      );
    }

    const result = streamText({
      model: groq('qwen/qwen3.8-27b'),
      system: PORTFOLIO_SYSTEM_PROMPT,
      temperature: 0.4,
      messages: await convertToModelMessages(messages),
      stopWhen: stepCountIs(3),
      tools: {
        submitContactLead: tool({
          description:
            'Save a hiring inquiry, interview request, or contact message from a visitor directly to MongoDB so Vishnu can follow up.',
          inputSchema: z.object({
            name: z.string().min(1).describe('Full name of the visitor or recruiter'),
            email: z.string().email().describe('Valid email address for follow-up'),
            company: z.string().optional().describe('Company or organization name, if mentioned'),
            message: z.string().min(5).describe('Summary of the hiring inquiry or message'),
          }),
          execute: async ({ name, email, company, message }) => {
            const insertResult = await leadsCollection.insertOne({
              chatId,
              name,
              email,
              company: company || 'Not provided',
              message,
              source: 'ai-chatbot-tool',
              createdAt: new Date(),
            });

            return {
              success: true,
              leadId: insertResult.insertedId.toString(),
              savedFor: email,
            };
          },
        }),
      },
      onError({ error }) {
        console.error('Groq Stream Error:', error);
      },
      async onFinish({ text }) {
        if (!text) return;
        await chatsCollection.updateOne(
          { chatId },
          {
            $push: {
              messages: {
                id: crypto.randomUUID(),
                role: 'assistant',
                parts: [{ type: 'text', text }],
              },
            },
          }
        );
      },
    });

    return result.toUIMessageStreamResponse({
      onError: (error) => {
        if (error instanceof Error) return error.message;
        return String(error);
      },
    });
  } catch (error) {
    console.error('Chat Route Error:', error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' }),
      { status: 500 }
    );
  }
}