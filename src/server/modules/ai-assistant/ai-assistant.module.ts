import { AiGamesController } from './ai-games.controller';
import { Module } from '@nestjs/common';
import { AiAssistantController } from './ai-assistant.controller';
import { AiAssistantService } from './ai-assistant.service';
import { AiAssistantRuntime } from './ai-assistant.runtime';
import { ChatContext } from './chat-context';
import { ContextSummary } from './context-summary';
import { MemberMemory } from './member-memory';

/**
 * AI Knowledge Assistant (OpenAI-compatible providers / Gemini) feature module.
 */
@Module({
  controllers: [AiAssistantController, AiGamesController],
  providers: [AiAssistantService, AiAssistantRuntime, ChatContext, ContextSummary, MemberMemory],
  exports: [AiAssistantService],
})
export class AiAssistantModule {}
