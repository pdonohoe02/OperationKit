/**
 * OpenAI-style function schemas (`SPECS`) and spec lookup for chat-agent tools.
 */
import { KB_FLAG_KINDS } from '@operationkit/shared'
import type { ChatAgent } from './agent-defs.js'
import { CARD_BRIEF_TOOL_HINT, DONE_WHEN_ARG, STOP_CONDITIONS_ARG } from './card-brief-args.js'
import { TIME_LIMIT_MINUTES_ARG, TIME_LIMIT_TOOL_HINT } from '../bot-time-limit.js'
import { MAX_SEARCH_RESULTS, DEFAULT_SEARCH_RESULTS } from './web-tools.js'
import { APP_ROUTES_DESCRIPTION } from './app-routes-tool.js'
import { MAX_CHILDREN, MAX_CRITERIA, MAX_SUGGESTED_RULES } from '../../../../shared/outcome-intake.js'
import {
  LIST_DEFAULT,
  LIST_MAX,
  LIST_STATUS_FILTERS,
  MAX_READ_CHARS,
  effectiveTools,
  fn,
  obj,
  type ToolSpec,
} from './tool-types.js'

export const SPECS: Record<string, ToolSpec[]> = {
  search: [fn('search', 'Search your knowledge folders by meaning and by exact words (hybrid). Returns matching files with a short snippet and score. Open one with read_file.',
    obj({
      q: { type: 'string', description: 'What to look for: a question, a topic, or exact words / IDs' },
      mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'], description: 'hybrid (default) = meaning + exact words; keyword = exact words only; semantic = meaning only' },
    }, ['q']))],
  list_folders: [fn('list_folders', 'List the files and folders inside one of your knowledge folders. Omit path to see your top-level folders.',
    obj({ path: { type: 'string', description: 'Folder path relative to the knowledge base, e.g. "notes/clients"' } }))],
  read_file: [fn('read_file', `Read one text file from your knowledge folders. A long file comes back one page at a time (about ${MAX_READ_CHARS} characters): when the result has "truncated": true, call again with "offset" set to the "next_offset" it returned, until next_offset is null.`,
    obj({
      path: { type: 'string', description: 'File path relative to the knowledge base' },
      offset: { type: 'integer', minimum: 0, description: 'Character position to start from. Omit for the start of the file; for the next page pass the next_offset of the previous result.' },
    }, ['path']))],
  write_doc: [fn('write_doc', 'Create or replace one .md/.txt/.csv file in your knowledge folders. Send the FULL new content; read the file first when editing.',
    obj({
      path: { type: 'string' },
      content: { type: 'string' },
      expected_mtime_ms: { type: 'number', description: 'Optional mtime_ms returned by read_file; if the file changed on disk since you read it, the write fails instead of overwriting.' },
    }, ['path', 'content']))],
  file_answer: [fn('file_answer', 'Save a good answer into the workspace knowledge base as a wiki page, linked from the pages it used, so later questions can build on it. Only save answers the person found useful. The answer is checked against the pages it cites first: one that cites a missing page, or makes claims its pages do not back up, is saved but kept out of search until a person reviews it.',
    obj({ question: { type: 'string' }, answer: { type: 'string', description: 'The answer in markdown; cite pages as [[folder/page.md]]' }, sources: { type: 'array', items: { type: 'string' }, description: 'Knowledge-base paths of the pages the answer used, e.g. "people/dana-ruiz.md"' } }, ['question', 'answer']))],
  // obj 901767: report a knowledge defect to the Cleanup queue. Never edits a page.
  flag_knowledge: [fn('flag_knowledge', 'Report that something in the knowledge base is MISSING, WRONG or OUT OF DATE, so a person or the curator can fix it later. This does NOT edit any page: use it instead of quietly rewriting a fact you are unsure about. Add a suggested fix when you know the right answer, and the card number you were working on when there is one. Filing the same defect again just counts it again.',
    obj({
      kind: { type: 'string', enum: [...KB_FLAG_KINDS], description: 'missing = not written down anywhere; wrong = a page says something untrue; stale = was true, now out of date' },
      subject: { type: 'string', description: 'What knowledge is affected, in a few words, e.g. "Acme billing contact"' },
      detail: { type: 'string', description: 'What is missing / wrong / out of date, and how you noticed' },
      page: { type: 'string', description: 'Optional knowledge-base-relative page path the defect is on (or belongs on), e.g. "organizations/acme.md"' },
      suggested_fix: { type: 'string', description: 'Optional: the correct fact or the text you would add. It is NOT applied automatically.' },
      card_id: { type: 'integer', description: 'Optional: the board card you were working on when you noticed' },
    }, ['kind', 'subject', 'detail']))],
  attach_image: [fn('attach_image', 'Attach an image so it renders inline in chat as a thumbnail the person can open full size. source "kb" = a path in your knowledge folders; "card_artifact" = a screenshot a board card saved to its objective memory (give objective_id and the artifact path, e.g. "live/screenshot.png" — list a card\'s files with get_objective first if unsure); "data" = base64 image bytes you generated yourself (e.g. a chart). PNG, JPEG, GIF or WebP only, 5 MB max.',
    obj({
      source: { type: 'string', enum: ['kb', 'card_artifact', 'data'] },
      path: { type: 'string', description: 'Required for "kb" and "card_artifact": the file path. For "data", an optional file name.' },
      objective_id: { type: 'integer', description: 'Required for "card_artifact": the card number the screenshot belongs to.' },
      data: { type: 'string', description: 'Required for "data": base64 image bytes (bare, or a data: URL).' },
      media_type: { type: 'string', description: 'Optional declared type for "data" — checked against the real bytes, never trusted alone.' },
      alt_text: { type: 'string', description: 'Short description of the image, for accessibility and the caption shown under it.' },
    }, ['source']))],
  create_objective: [fn('create_objective', 'Hand a bigger job to the team board as a card. Coding tools pick it up and do the work; you can check its status later with get_objective. Use for anything that takes more than a few minutes. Look at the board first (list_objectives) so you do not file work that is already there. A retry never means file again: the same request returns the card already filed, and an open card with a near-identical title comes back as "possible duplicate #N" with nothing filed. The result says whether the card will start by itself; a card that did not start still EXISTS, so start or follow that card, never re-create it. ' + CARD_BRIEF_TOOL_HINT + ' ' + TIME_LIMIT_TOOL_HINT,
    obj({
      title: { type: 'string', description: 'Short, specific title' },
      description: { type: 'string', description: 'What to do and the context. Put what "done" looks like in done_when and the stop cases in stop_conditions, not here.' },
      done_when: DONE_WHEN_ARG,
      stop_conditions: STOP_CONDITIONS_ARG,
      time_limit_minutes: TIME_LIMIT_MINUTES_ARG,
      workspace: { type: 'string', description: 'Workspace slug to file the card in. Omit for this chat\'s workspace. Only workspaces this bot is granted and the person belongs to are accepted.' },
      parent_id: { type: 'integer', description: 'File this card UNDER another card: that card\'s number. Use it whenever the work belongs to an existing card, instead of writing "Parent: #N" in the text. The parent must be a top-level card you can see; the new card lands in the parent\'s workspace.' },
      idempotency_key: { type: 'string', description: 'One key per card you intend to file (any short unique string, no spaces). Reuse it word for word if you call again for the SAME card: you get the card already filed, never a second one. Use a new key for a different card.' },
      file_anyway: { type: 'boolean', description: 'Only after a result said "possible duplicate #N" and you checked that card is different work: true files the new card anyway.' },
      loop_id: { type: 'integer', description: 'The loop (L-<id>) this card does work for. The card is filed in the loop\'s workspace and linked to it. Only the loop\'s owner bot may. Only while loops are switched on. Leave out (and leave out parent_id) and, while loops are on, a standalone card opens and links a new loop automatically; a card filed under parent_id inherits that parent\'s loop instead.' },
    }, ['title', 'description']))],
  propose_outcome: [fn('propose_outcome', 'When the person states an OUTCOME they want (a result, not a quick question), propose how the board will deliver it, for them to approve. Nothing is filed: they see the breakdown in this chat, can edit every line, and press "Approve and start"; only then are the cards filed and started. Give ONE outcome card in their words, a checkable done_when, and acceptance criteria a reviewer can test; split into child cards only when the parts are genuinely independent. Never ask them to pick skills, tools or knowledge folders: that is your job. A standing rule they want on every card (for example "before-and-after screenshots on every PR") goes in standing_rules, never in a skill file. Do not also file these cards with create_objective. While loops are on: every card started from chat belongs to an open loop. Pass loop_id to attach this outcome to an open loop you already own for it; leave it out and approval opens and links a new loop automatically.',
    obj({
      outcome: { type: 'string', description: 'The outcome in the person\'s own words, verbatim or near it.' },
      loop_id: { type: 'integer', description: 'The loop (L-<id>) this outcome does work for. Only while loops are switched on; only the loop\'s owner bot may. Leave out to open and link a new loop automatically on approval.' },
      title: { type: 'string', description: 'Short title of the outcome card, saying the result ("Contact form on the website emails sales").' },
      brief: { type: 'string', description: 'What to build or change, where, and the context a stranger needs. Not the definition of done.' },
      done_when: DONE_WHEN_ARG,
      criteria: {
        type: 'array', minItems: 1, maxItems: MAX_CRITERIA,
        description: 'Acceptance criteria: each ONE concrete, testable statement an independent reviewer checks (not "it works").',
        items: obj({
          criterion: { type: 'string' },
          type: { type: 'string', enum: ['functional', 'visual', 'data'] },
          method: { type: 'string', enum: ['browser', 'api', 'doc'], description: 'How the reviewer verifies it' },
        }, ['criterion']),
      },
      stop_conditions: STOP_CONDITIONS_ARG,
      children: {
        type: 'array', maxItems: MAX_CHILDREN,
        description: 'Only when the outcome has independent parts that can run in parallel: one child card per part, each with its own done_when and criteria. Leave out for a single piece of work.',
        items: obj({
          title: { type: 'string' },
          brief: { type: 'string' },
          done_when: { type: 'string' },
          criteria: { type: 'array', items: obj({ criterion: { type: 'string' }, type: { type: 'string', enum: ['functional', 'visual', 'data'] }, method: { type: 'string', enum: ['browser', 'api', 'doc'] } }, ['criterion']) },
          stop_conditions: { type: 'array', items: { type: 'string' } },
        }, ['title', 'brief', 'done_when', 'criteria']),
      },
      standing_rules: {
        type: 'array', maxItems: MAX_SUGGESTED_RULES,
        description: 'Rules the person asked to apply to EVERY future card in this workspace, e.g. "before-and-after screenshots in the pull request". They are saved only when the person approves. applies_to "pr" (default) = only cards that open a pull request. Each rule needs its why (the person\'s reason, one sentence); add revisit when they said when it stops applying.',
        items: obj({
          text: { type: 'string' },
          applies_to: { type: 'string', enum: ['pr', 'all'] },
          why: { type: 'string', description: 'One sentence: why this rule should apply to every card, in the person\'s terms. Required.' },
          revisit: { type: 'string', description: 'Optional: when to look at the rule again, a date YYYY-MM-DD or a condition ("when the reviewer can open previews").' },
        }, ['text', 'why']),
      },
      workspace: { type: 'string', description: 'Workspace slug for the cards. Omit for this chat\'s workspace.' },
    }, ['outcome', 'title', 'brief', 'done_when', 'criteria'])),
    // obj 902671: the person replied to a breakdown that is still waiting; the bot edits THAT one in place.
    fn('revise_proposed_outcome', 'Change a breakdown you already proposed in THIS chat that is still waiting for the person\'s approval, after they replied to it or asked to change it. It updates that same proposal in place (no second copy appears) and files NOTHING: only the person\'s "Approve and start" click files and starts cards, and their reply is never an approval. Send ONLY the fields they asked to change; a field you leave out stays exactly as it is now, including edits they made by hand. To change one item of a list (criteria, children, stop_conditions, standing_rules) send the whole list with the other items copied unchanged. Refused for a proposal that is already approved or discarded, made by another agent, or made in another chat.',
      obj({
        proposal_id: { type: 'integer', description: 'The proposal to change: the proposal_id propose_outcome returned, or the one named in the person\'s reply.' },
        change_summary: { type: 'string', description: 'ONE plain line for the person saying what changed ("Dropped part 1 and added a criterion about mobile").' },
        title: { type: 'string', description: 'New title of the outcome card. Leave out to keep it.' },
        brief: { type: 'string', description: 'New brief. Leave out to keep it.' },
        done_when: { type: 'string', description: 'New "done when": one checkable statement. Leave out to keep it.' },
        criteria: {
          type: 'array', minItems: 1, maxItems: MAX_CRITERIA,
          description: 'The FULL new list of acceptance criteria of the outcome card. Leave out to keep the list as it is.',
          items: obj({
            criterion: { type: 'string' },
            type: { type: 'string', enum: ['functional', 'visual', 'data'] },
            method: { type: 'string', enum: ['browser', 'api', 'doc'] },
          }, ['criterion']),
        },
        stop_conditions: { type: 'array', items: { type: 'string' }, description: 'The FULL new list of stop conditions ([] = none). Leave out to keep it.' },
        children: {
          type: 'array', maxItems: MAX_CHILDREN,
          description: 'The FULL new list of child cards (parts); [] = one card, no split. Leave out to keep the parts as they are.',
          items: obj({
            title: { type: 'string' },
            brief: { type: 'string' },
            done_when: { type: 'string' },
            criteria: { type: 'array', items: obj({ criterion: { type: 'string' }, type: { type: 'string', enum: ['functional', 'visual', 'data'] }, method: { type: 'string', enum: ['browser', 'api', 'doc'] } }, ['criterion']) },
            stop_conditions: { type: 'array', items: { type: 'string' } },
          }, ['title', 'brief', 'done_when', 'criteria']),
        },
        standing_rules: {
          type: 'array', maxItems: MAX_SUGGESTED_RULES,
          description: 'The FULL new list of suggested standing rules ([] = none). Leave out to keep it.',
          items: obj({
            text: { type: 'string' },
            applies_to: { type: 'string', enum: ['pr', 'all'] },
            why: { type: 'string' },
            revisit: { type: 'string' },
          }, ['text', 'why']),
        },
      }, ['proposal_id', 'change_summary']))],
  raise_decision: [fn('raise_decision', 'Ask the person to DECIDE something on a board card or a loop, with a short briefing. It shows at the top of the card (or loop) and in this chat with a Q&A thread and Approve/Deny; their choice is sent to the card (a loop-only answer goes to the loop\'s owner bot). Use this instead of asking for a decision in prose. Give card_id, or loop_id alone for a decision about a loop as a whole. Under about 200 words in total. Refused if the question or options are missing. A deploy or merge never runs from the answer: an option that deploys or merges must say in its next that the person types deploy / merge in this chat (e.g. "You type deploy in this chat and I run it.").',
    obj({
      card_id: { type: 'integer', description: 'The card the decision is about. Omit only for a decision about a loop as a whole (then give loop_id).' },
      loop_id: { type: 'integer', description: 'The loop (L-<id>) the decision is about. With card_id, the card must be in that loop. Without card_id, the decision is about the loop as a whole; only its owner bot or a helper may raise it.' },
      context: { type: 'string', description: '2-3 sentences: where we are, what the decision is for, where it fits in the system' },
      question: { type: 'string', description: 'The decision as ONE question' },
      options: {
        type: 'array', minItems: 2, maxItems: 4, description: '2-4 options',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'A, B, C or D' },
            label: { type: 'string', description: 'Short name of the option' },
            pros: { type: 'array', items: { type: 'string' }, description: '1-3 short pros' },
            cons: { type: 'array', items: { type: 'string' }, description: '1-3 short cons' },
            next: { type: 'string', description: 'What happens right after if this is chosen' },
          },
          required: ['label', 'pros', 'cons', 'next'],
          additionalProperties: false,
        },
      },
      recommended: { type: 'string', description: 'The key of the option you recommend' },
      recommended_why: { type: 'string', description: 'One sentence: why' },
      secret_request: {
        type: 'object',
        description: 'Optional: when this decision needs a secret (API key, token, cookie, login) from the person. Renders an inline masked form right on the decision instead of sending a separate form in chat.',
        properties: {
          name: { type: 'string', description: 'UPPER_SNAKE store name, e.g. GROK_SESSION_COOKIE' },
          label: { type: 'string', description: 'Short heading for the form, e.g. "Grok session cookie"' },
          instructions: { type: 'string', description: 'Short plain-language instructions on where and how to find or gather the credential.' },
          scope: { type: 'string', enum: ['workspace', 'global', 'workspace_user'], description: 'Suggested store scope (default: workspace).' },
          kind: { type: 'string', enum: ['token', 'login'], description: 'token = one masked field (default); login = small login form.' },
          fields: {
            type: 'array',
            description: 'login only, optional: custom fields to request.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                sensitive: { type: 'boolean' },
                optional: { type: 'boolean' },
              },
              required: ['label'],
              additionalProperties: false,
            },
          },
        },
        required: ['name', 'instructions'],
        additionalProperties: false,
      },
    }, ['context', 'question', 'options', 'recommended', 'recommended_why']))],
  get_objective: [fn('get_objective', 'Read one board card by number: status, workspace, latest result, AI review verdict, PR link, hold (queue_hold / blocked_by), owner bot, its decisions with what the owner chose (who, when, result) and the recent card thread. Works for any card on a board the person can see, not only cards this chat filed.',
    obj({ id: { type: 'integer' } }, ['id']))],
  list_objectives: [fn('list_objectives', 'List the real board cards the person can see (every workspace they belong to, most recently updated first). Default: the open pipeline (planning, queue, working, ai_review, review — not done/cancelled). Pass workspace to narrow to one board, status for one column ("blocked" = a blocker is raised). counts covers ALL matching cards even when the list is cut short.',
    obj({
      workspace: { type: 'string', description: 'Workspace slug to narrow to. Omit for every workspace the person can see.' },
      status: { type: 'string', enum: [...LIST_STATUS_FILTERS], description: 'One column only.' },
      limit: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Default ${LIST_DEFAULT}` },
    }))],
  board_briefing: [fn('board_briefing', 'What is waiting on the person, on the boards they can see: cards in review (accept or bounce), failed AI reviews, blockers, secrets a worker needs, stuck workers — plus how many open cards sit in each column. Use for "what is waiting on me?", "what is blocked?" or a daily summary.',
    obj({
      workspace: { type: 'string', description: 'Workspace slug to narrow to. Omit for every workspace the person can see.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most items to return. Default 20' },
    }))],
  // obj 901493: where a page, tab or setting is in the app, from the generated app map.
  app_routes: [fn('app_routes', APP_ROUTES_DESCRIPTION,
    obj({ query: { type: 'string', description: 'A page, panel or setting name, or an old path to check (for example "queue auto-start"). Omit to list every page.' } }))],
  // obj 900671: the public web.
  web_search: [fn('web_search', 'Search the public web for current information (news, prices, docs, companies, people in the news). Returns titles, URLs and snippets; open a result with web_fetch to read it in full. Cite the URLs you use.',
    obj({
      query: { type: 'string', description: 'What to search for' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_RESULTS, description: `Number of results. Default ${DEFAULT_SEARCH_RESULTS}` },
    }, ['query']))],
  web_fetch: [fn('web_fetch', 'Read one public web page (http or https) and return its text. Use it to open a search result or a link the person gives you. Private and internal addresses cannot be read.',
    obj({ url: { type: 'string', description: 'The full page URL, e.g. https://example.com/pricing' } }, ['url']))],
  // obj 900749: use a named secret without seeing it (the secrets broker).
  secrets: [
    fn('secrets_list', 'List the secrets you may USE in this workspace, by NAME, with the hosts each one may be sent to. You never see a value. usable=false means no host is allowed yet (an admin gives this bot the secret under Secret access on the bot settings page).',
      obj({})),
    fn('secret_http', 'Call an HTTPS API with a named secret. Write {{secret:NAME}} where the key goes (a header value, the URL path/query, or a body string), e.g. headers {"Authorization": "Bearer {{secret:STRIPE_KEY}}"}. The server adds the real value only on the outgoing request, only to a host that secret allows, and gives you the reply with the value blanked out. NEVER ask the person to paste a key and never write one into a message.',
      obj({
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], description: 'Default GET' },
        url: { type: 'string', description: 'Absolute https:// URL' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        body: { type: 'string', description: 'Request body. For JSON, send the JSON text and a Content-Type: application/json header.' },
      }, ['url']))],
  // obj 900859: talk to another bot. The message wakes the other bot; its reply comes back on the same thread.
  bot_messages: [
    fn('message_bot', 'Send a message to ANOTHER BOT on this install (by its slug or name) and get its answer. The other bot is woken with your message, works on it with its own tools, and its reply is posted back into this chat on the same thread — usually within a minute. To follow up on a thread, pass its conversation_id instead of "to". Messages go only to bots that may work in the same workspace. The thread is readable by the people of that workspace in the Bots page, so do not put anything there they should not see.',
      obj({
        to: { type: 'string', description: 'The other bot\'s slug (e.g. "dev") or name. Omit when replying on conversation_id.' },
        text: { type: 'string', description: 'What you want the other bot to know or do. Be specific: it does not see this chat.' },
        conversation_id: { type: 'integer', description: 'Continue an existing bot conversation instead of starting one.' },
        workspace: { type: 'string', description: 'Workspace slug to hold the conversation in. Omit for this chat\'s workspace.' },
        subject: { type: 'string', description: 'A short title for a new conversation.' },
        loop_id: { type: 'integer', description: 'The loop (L-<id>) this message is about. You must own or help on it, the other bot must be its owner or a helper (add_loop_helper first), and the conversation must be in the loop\'s workspace. The reply is also written on the loop. Only while loops are switched on.' },
      }, ['text'])),
    fn('list_bot_conversations', 'List your conversations with other bots (newest first): who, which workspace, the last message and whether a message is still waiting for a reply.',
      obj({
        with: { type: 'string', description: 'Only conversations with this bot (slug).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' },
      })),
    fn('read_bot_conversation', 'Read one of your bot conversations in full: every message, reply and delivery status.',
      obj({ conversation_id: { type: 'integer' } }, ['conversation_id'])),
  ],
  email: [
    fn('email_list_inbox', 'List recent emails in the inbox (newest first).',
      obj({ limit: { type: 'integer', minimum: 1, maximum: 50 }, unread_only: { type: 'boolean' } })),
    fn('email_read', 'Read one email in full.', obj({ id: { type: 'string' } }, ['id'])),
    fn('email_create_draft', 'Prepare an email DRAFT. It is NOT sent: the person reviews it and presses Send themselves.',
      obj({ to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, in_reply_to: { type: 'string', description: 'Email id this replies to, if any' } }, ['to', 'subject', 'body'])),
  ],
  calendar: [
    fn('calendar_list_events', 'List calendar events between two dates (ISO 8601). Defaults to the next 7 days.',
      obj({ from: { type: 'string' }, to: { type: 'string' } })),
    fn('calendar_draft_event', 'Prepare a calendar event or invite as a DRAFT. It is NOT added: the person reviews it and presses "Add to calendar".',
      obj({ title: { type: 'string' }, start: { type: 'string', description: 'ISO 8601 date-time' }, end: { type: 'string', description: 'ISO 8601 date-time' }, with: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } }, ['title', 'start', 'end'])),
  ],
}

/** The function specs this agent may call — only what its file lists (plus implied board reads). */
export function toolSpecsFor(agent: ChatAgent): ToolSpec[] {
  const out: ToolSpec[] = []
  for (const t of effectiveTools(agent)) out.push(...(SPECS[t] ?? []))
  return out
}

/** Which agent-file tool name a function belongs to (email_read → email). */
export function owningTool(fnName: string): string | null {
  for (const [tool, specs] of Object.entries(SPECS)) if (specs.some(s => s.function.name === fnName)) return tool
  return null
}
