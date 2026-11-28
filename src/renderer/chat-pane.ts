import { MAX_FILE_EXCERPTS } from '../shared/file-excerpt.js';
import {
  latestRevision,
  locateMessage,
  revisionsOf,
} from '../shared/message-history.js';
import type {
  ApprovalRequest,
  QuestionRequest,
  ProjectSkill,
  ChatApi,
  ChatJob,
  ChatTurn,
  Conversation,
  ContextPreview,
  RunSettings,
  FileExcerpt,
  FileNote,
  FileSource,
  Passage,
  MessageAddress,
  MessageRevision,
} from '../shared/notebook-api.js';
import { harnessLabels } from '../shared/run-settings.js';
import { renderRichText } from './rich-text.js';
import { RunSettingsControl } from './run-settings-control.js';
import type { SelectionActions } from './selection-toolbar.js';
import { renderRunActivity } from './run-activity.js';
import { SkillPicker } from './skill-picker.js';
import { ContextMenu } from './context-menu.js';

const noExcerpts: FileExcerpt[] = [];
const noPassages: Passage[] = [];
const discussionHoldMs = 500;
const discussionHoldSlop = 8;

export class ChatPane {
  private readonly chatList =
    document.querySelector<HTMLUListElement>('#chat-list')!;
  private readonly transcript =
    document.querySelector<HTMLElement>('#chat-transcript')!;
  private readonly input =
    document.querySelector<HTMLTextAreaElement>('#chat-input')!;
  private readonly sendButton =
    document.querySelector<HTMLButtonElement>('#chat-send')!;
  private readonly steerButton =
    document.querySelector<HTMLButtonElement>('#chat-steer')!;
  private readonly liveActivity =
    document.querySelector<HTMLDetailsElement>('#live-activity')!;
  private readonly skills: SkillPicker;
  private readonly notices = new Map<string, string>();
  private questions: QuestionRequest[] = [];
  private approvalSignature = '';
  private codex = false;
  private readonly runSettings: RunSettingsControl;
  private readonly chatMenu: ContextMenu;
  private readonly previewButton =
    document.querySelector<HTMLButtonElement>('#preview-context')!;
  private readonly lookup =
    document.querySelector<HTMLInputElement>('#notebook-lookup')!;
  private readonly lookupDrafts = new Set<string>();
  private readonly newButton =
    document.querySelector<HTMLButtonElement>('#new-chat')!;
  private readonly status =
    document.querySelector<HTMLElement>('#chat-status')!;
  private readonly error = document.querySelector<HTMLElement>('#chat-error')!;
  private readonly search =
    document.querySelector<HTMLInputElement>('#chat-search')!;
  private readonly results = document.querySelector<HTMLElement>(
    '#chat-search-results',
  )!;
  private readonly approvalPanel =
    document.querySelector<HTMLElement>('#chat-approvals')!;
  private readonly parentChat =
    document.querySelector<HTMLElement>('#parent-chat')!;
  private readonly stage = document.querySelector<HTMLElement>('#chat-stage')!;
  private readonly sideActions =
    document.querySelector<HTMLElement>('#side-chat-actions')!;
  private readonly backButton =
    document.querySelector<HTMLButtonElement>('#side-chat-back')!;
  private readonly expandButton =
    document.querySelector<HTMLButtonElement>('#side-chat-expand')!;
  private readonly notesHost =
    document.querySelector<HTMLElement>('#file-notes')!;
  private readonly transcriptSignatures = new WeakMap<Element, string>();
  private readonly capturePassage = new WeakMap<
    Element,
    (range: Range) => Passage | undefined
  >();
  private readonly fileSides = new Map<
    string,
    {
      origin?: string;
      restore: () => void;
      expand: () => void;
      collapse: () => void;
    }
  >();
  private readonly expanded = new Set<string>();
  private discussionRoot?: string;
  private discussionTreeSignature = '';
  private parentSignature = '';
  private fileNotes: FileNote[] = [];
  private fileNotesSignature = '';
  private readonly draftPassages = new Map<string, Passage[]>();
  private readonly scrollPositions = new Map<string, number>();
  private readonly openRecords = new Set<string>();
  private readonly openMenus = new Set<string>();
  private root = '';
  private approvals: ApprovalRequest[] = [];
  private readonly activeChat = new Map<string, string>();
  private readonly drafts = new Map<string, string>();
  private readonly draftExcerpts = new Map<string, FileExcerpt[]>();
  private readonly excerptDraft =
    document.querySelector<HTMLElement>('#draft-excerpts')!;
  private excerptLinks: {
    button: HTMLButtonElement;
    excerpt: FileExcerpt;
  }[] = [];
  private excerptCheck = 0;
  private readonly requestIds = new Map<
    string,
    {
      question: string;
      excerpts: FileExcerpt[];
      passages: Passage[];
      lookupEnabled: boolean;
      settings: RunSettings;
      skills: ProjectSkill[];
      queueNext: boolean;
      id: string;
    }
  >();
  private readonly submitting = new Set<string>();
  private projectId?: string;
  private chats: Conversation[] = [];
  private available = false;
  private request = 0;

  constructor(
    private readonly api: ChatApi,
    private readonly excerptNavigation: {
      canJump(excerpt: FileExcerpt): Promise<boolean>;
      jump(excerpt: FileExcerpt): Promise<boolean>;
    },
    private readonly reveal: () => void,
    private readonly showNotes: (notes: FileNote[]) => void,
  ) {
    this.chatMenu = new ContextMenu('#chat-menu', (error) =>
      this.showError(error),
    );
    this.skills = new SkillPicker(api, this.input, () => {
      if (this.current) this.drafts.set(this.current.id, this.input.value);
      this.renderComposer();
    });
    document
      .querySelector('#chat-integrations')!
      .addEventListener('click', () => void this.showIntegrations());
    this.steerButton.addEventListener('click', () => void this.steer());
    this.runSettings = new RunSettingsControl(api, () => this.renderComposer());
    window.setInterval(() => void this.refreshExcerptLinks(), 1500);
    void api
      .chatRuntime()
      .then((mode) => {
        this.codex = mode === 'codex';
        this.renderComposer();
        const banner = document.querySelector<HTMLElement>('#chat-runtime')!;
        banner.hidden = mode !== 'demo';
        banner.textContent =
          mode === 'demo'
            ? 'Demo runtime · Responses are generated locally.'
            : '';
        this.render(false);
      })
      .catch((error: unknown) => this.showError(error));
    this.backButton.addEventListener('click', () => {
      const chat = this.current;
      if (!chat) return;
      if (chat.source) this.navigate(chat.source.conversationId);
      else {
        const side = this.fileSides.get(chat.id);
        if (!side) return;
        this.fileSides.delete(chat.id);
        if (side.origin) this.navigate(side.origin);
        else if (this.projectId) {
          this.rememberScroll();
          this.activeChat.delete(this.projectId);
          this.render(true);
        }
        side.restore();
      }
    });
    this.expandButton.addEventListener('click', () => {
      const chat = this.current;
      if (!chat) return;
      const expand = !this.expanded.has(chat.id);
      if (expand) this.expanded.add(chat.id);
      else this.expanded.delete(chat.id);
      const fileSide = this.fileSides.get(this.mainChat(chat).id);
      this.preserveScroll(() => this.renderSide(chat));
      if (fileSide) {
        if (expand) fileSide.expand();
        else fileSide.collapse();
      }
    });
    void api
      .supportsNotebookLookup()
      .then((supported) => {
        document.querySelector<HTMLElement>(
          '#notebook-lookup-setting',
        )!.hidden = !supported;
      })
      .catch((error: unknown) => this.showError(error));
    this.lookup.addEventListener('change', () => {
      if (!this.current) return;
      if (this.lookup.checked) this.lookupDrafts.add(this.current.id);
      else this.lookupDrafts.delete(this.current.id);
    });
    this.previewButton.addEventListener(
      'click',
      () => void this.previewContext(),
    );
    this.search.addEventListener('input', () => this.renderSearch());
    this.newButton.addEventListener('click', () => void this.create());
    this.input.addEventListener('input', () => {
      if (this.current) this.drafts.set(this.current.id, this.input.value);
      this.renderComposer();
    });
    this.input.addEventListener('keydown', (event) => {
      if (
        event.defaultPrevented ||
        event.key !== 'Enter' ||
        event.shiftKey ||
        event.isComposing
      )
        return;
      event.preventDefault();
      if (!event.repeat && !this.sendButton.disabled)
        this.input.form?.requestSubmit(this.sendButton);
    });
    document
      .querySelector('#chat-composer')!
      .addEventListener('submit', (event) => {
        event.preventDefault();
        void this.send();
      });
    api.onChatChanged((id) => {
      if (this.projectId === id) void this.refresh(id);
    });
  }

  selection(range: Range): SelectionActions | undefined {
    const id = this.projectId;
    const start = range.startContainer;
    const root = (
      start instanceof Element ? start : start.parentElement
    )?.closest('.chat-rich');
    const passage = root && this.capturePassage.get(root)?.(range);
    if (!id || !passage) return;
    return {
      annotate: async () => this.editMessage(id, passage, undefined, passage),
      ask: async () => {
        const origin = this.current?.id;
        const discussion = await this.api.createDiscussion(id, passage);
        if (this.projectId !== id || this.current?.id !== origin) return;
        await this.openCreated(discussion);
      },
      add: async () => {
        if (!this.available || this.projectId !== id)
          throw new Error(
            'Locate the project folder before attaching a passage.',
          );
        const chat = this.current;
        if (!chat) return;
        const passages = this.draftPassages.get(chat.id) ?? noPassages;
        if (passages.length >= 5)
          throw new Error('Remove a passage before adding another.');
        this.draftPassages.set(chat.id, [...passages, passage]);
        this.renderDraftExcerpts();
        this.input.focus();
      },
    };
  }

  annotateFile(excerpt: FileExcerpt): void {
    this.editText(
      'Annotate file selection',
      '',
      (text) => this.api.addFileNote(excerpt.projectId, excerpt, text),
      excerpt.text,
    );
  }

  async openFile(
    projectId: string,
    source: FileSource,
    side: { restore: () => void; expand: () => void; collapse: () => void },
  ): Promise<void> {
    const origin = this.current?.id;
    const fileChat = await this.api.createFileChat(projectId, source);
    if (
      this.projectId !== projectId ||
      (this.current?.id !== origin && this.current?.id !== fileChat.id)
    )
      return;
    this.fileSides.set(fileChat.id, { ...side, origin });
    side.collapse();
    await this.openCreated(fileChat);
  }

  private async openCreated(chat: Conversation): Promise<void> {
    this.rememberScroll();
    this.activeChat.set(chat.projectId, chat.id);
    if (!this.chats.some(({ id }) => id === chat.id)) this.chats.push(chat);
    this.render(true);
    await this.refresh(chat.projectId);
    if (this.current?.id === chat.id) this.input.focus();
  }

  async attachExcerpt(excerpt: FileExcerpt): Promise<void> {
    const id = this.projectId;
    if (!id || id !== excerpt.projectId || !this.available)
      throw new Error('The excerpt belongs to another project.');
    let chat = this.current;
    if (!chat) {
      chat = await this.api.createChat(id);
      if (this.projectId !== id) return;
      await this.openCreated(chat);
    }
    const excerpts = this.draftExcerpts.get(chat.id) ?? noExcerpts;
    if (excerpts.length >= MAX_FILE_EXCERPTS)
      throw new Error('Remove an excerpt before adding another.');
    this.draftExcerpts.set(chat.id, [...excerpts, excerpt]);
    if (this.current?.id === chat.id) {
      this.renderDraftExcerpts();
      this.input.focus();
    }
  }

  async refreshExcerptLinks(hide = false): Promise<void> {
    const check = ++this.excerptCheck;
    await Promise.all(
      this.excerptLinks.map(async ({ button, excerpt }) => {
        if (hide) button.hidden = true;
        const matches =
          this.available && (await this.excerptNavigation.canJump(excerpt));
        if (check === this.excerptCheck && button.isConnected)
          button.hidden = !matches;
      }),
    );
  }

  private excerptCard(excerpt: FileExcerpt): HTMLElement {
    const section = document.createElement('section');
    section.className = 'file-excerpt';
    const label = document.createElement('strong');
    label.textContent =
      excerpt.path +
      ':' +
      excerpt.startLine +
      (excerpt.startLine !== excerpt.endLine ? '–' + excerpt.endLine : '') +
      (excerpt.unsaved ? ' · Unsaved buffer' : ' · Saved file');
    label.title = excerpt.capturedAt;
    const text = document.createElement('pre');
    text.textContent = excerpt.text;
    section.append(label, text);
    return section;
  }

  private passageCard(passage: Passage): HTMLElement {
    const section = document.createElement('section');
    section.className = 'file-excerpt';
    const label = document.createElement('strong');
    label.textContent =
      'Chat quote · ' +
      (this.chats.find((chat) => chat.id === passage.conversationId)?.title ??
        'Saved revision');
    const quote = document.createElement('blockquote');
    quote.append(renderRichText(passage.quote).root);
    section.append(label, quote);
    return section;
  }

  private renderDraftExcerpts(): void {
    this.excerptDraft.replaceChildren();
    const chat = this.current;
    if (!chat) return;
    for (const passage of this.draftPassages.get(chat.id) ?? []) {
      const card = this.passageCard(passage);
      card.append(
        this.action('Remove quote', async () => {
          this.draftPassages.set(
            chat.id,
            (this.draftPassages.get(chat.id) ?? []).filter(
              (item) => item !== passage,
            ),
          );
          this.renderDraftExcerpts();
        }),
      );
      this.excerptDraft.append(card);
    }
    for (const excerpt of this.draftExcerpts.get(chat.id) ?? []) {
      const card = this.excerptCard(excerpt);
      card.append(
        this.action('Remove excerpt', async () => {
          const rest = (this.draftExcerpts.get(chat.id) ?? []).filter(
            (item) => item !== excerpt,
          );
          this.draftExcerpts.set(chat.id, rest);
          this.renderDraftExcerpts();
        }),
      );
      this.excerptDraft.append(card);
    }
  }

  private renderSavedExcerpt(excerpt: FileExcerpt): HTMLElement {
    const card = this.excerptCard(excerpt);
    const button = this.action('Jump to file excerpt', async () => {
      if (!(await this.excerptNavigation.jump(excerpt))) {
        button.hidden = true;
        throw new Error(
          'The captured source no longer matches the current buffer or file.',
        );
      }
    });
    button.hidden = true;
    card.append(button);
    this.excerptLinks.push({ button, excerpt });
    return card;
  }

  hide(): void {
    this.chatMenu.close();
    this.rememberScroll();
    this.projectId = undefined;
    this.available = false;
    this.request++;
    this.chats = [];
    this.approvals = [];
    this.questions = [];
    this.fileNotes = [];
    this.showNotes(this.fileNotes);
    this.error.hidden = true;
    this.render(true);
  }

  show(projectId: string, root: string): void {
    this.root = root;
    if (this.projectId !== projectId) {
      this.chatMenu.close();
      this.rememberScroll();
      this.projectId = projectId;
      this.discussionRoot = undefined;
      this.available = false;
      this.chats = [];
      this.approvals = [];
      this.questions = [];
      this.fileNotes = [];
      this.showNotes(this.fileNotes);
      this.search.value = '';
      this.error.hidden = true;
      this.render(true);
    }
    void this.refresh(projectId);
  }

  setAvailable(available: boolean): void {
    this.available = available;
    this.render(false);
  }

  private get current(): Conversation | undefined {
    const id = this.projectId && this.activeChat.get(this.projectId);
    return this.chats.find((chat) => chat.id === id);
  }

  private async refresh(projectId: string): Promise<void> {
    const request = ++this.request;
    try {
      const [chats, approvals, notes, questions] = await Promise.all([
        this.api.listChats(projectId),
        this.api.listApprovals(projectId),
        this.api.listFileNotes(projectId),
        this.api.listQuestions(projectId),
      ]);
      if (this.projectId !== projectId || request !== this.request) return;
      const previous = this.current?.id;
      const savedIds = new Set(chats.map(({ id }) => id));
      this.forgetChats(
        this.chats.filter(({ id }) => !savedIds.has(id)).map(({ id }) => id),
      );
      this.chats = chats;
      this.approvals = approvals;
      this.questions = questions;
      this.fileNotes = notes;
      if (!this.current) {
        const next = chats.find((chat) => !chat.source);
        if (next) this.activeChat.set(projectId, next.id);
        else this.activeChat.delete(projectId);
      }
      this.render(previous !== this.current?.id);
    } catch (error) {
      if (this.projectId === projectId && request === this.request)
        this.showError(error);
    }
  }

  private rememberScroll(): void {
    const chat = this.current;
    if (chat && this.transcript.clientHeight)
      this.scrollPositions.set(chat.id, this.transcript.scrollTop);
  }

  private forgetChats(ids: string[]): void {
    if (!ids.length) return;
    const deleted = new Set(ids);
    if (this.discussionRoot && deleted.has(this.discussionRoot))
      this.discussionRoot = undefined;
    this.chatMenu.close();
    for (const id of ids) {
      this.drafts.delete(id);
      this.skills.clear(id);
      this.notices.delete(id);
      this.draftExcerpts.delete(id);
      this.draftPassages.delete(id);
      this.lookupDrafts.delete(id);
      this.scrollPositions.delete(id);
      this.fileSides.delete(id);
      this.expanded.delete(id);
      this.requestIds.delete(id);
      this.submitting.delete(id);
    }
    this.runSettings.forgetChats(ids);
    for (const [projectId, chatId] of this.activeChat) {
      if (deleted.has(chatId)) this.activeChat.delete(projectId);
    }
    for (const [chatId, passages] of this.draftPassages) {
      this.draftPassages.set(
        chatId,
        passages.filter((passage) => !deleted.has(passage.conversationId)),
      );
    }
    for (const [chatId, request] of this.requestIds) {
      if (
        request.passages.some((passage) => deleted.has(passage.conversationId))
      )
        this.requestIds.delete(chatId);
    }
    for (const [chatId, side] of this.fileSides) {
      if (side.origin && deleted.has(side.origin))
        this.fileSides.delete(chatId);
    }
  }

  private async deleteChat(chat: Conversation): Promise<void> {
    if (
      !window.confirm(
        'Delete “' +
          chat.title +
          '” and all of its linked discussions?\n\nThis cannot be undone. Quotes from this chat will be removed from unsent drafts. Your project files and other chats will be kept.',
      )
    )
      return;
    this.error.hidden = true;
    const deleted = await this.api.deleteChat(chat.projectId, chat.id);
    this.forgetChats(deleted);
    if (this.projectId !== chat.projectId) return;
    await this.refresh(chat.projectId);
    if (this.projectId !== chat.projectId) return;
    const mainId = this.current && this.mainChat(this.current).id;
    const next = [
      ...this.chatList.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.dataset.chatId === mainId);
    (next ?? this.newButton).focus();
  }

  preserveScroll(updateLayout: () => void): void {
    this.rememberScroll();
    updateLayout();
    if (this.current && this.transcript.clientHeight) {
      this.transcript.scrollTop =
        this.scrollPositions.get(this.current.id) ??
        this.transcript.scrollHeight;
    }
  }

  private navigate(chatId: string): void {
    if (!this.projectId) return;
    this.rememberScroll();
    this.activeChat.set(this.projectId, chatId);
    this.error.hidden = true;
    this.render(true);
  }

  private mainChat(chat: Conversation): Conversation {
    const visited = new Set<string>();
    while (chat.source && !visited.has(chat.id)) {
      visited.add(chat.id);
      const parent = this.chats.find(
        (item) => item.id === chat.source?.conversationId,
      );
      if (!parent) break;
      chat = parent;
    }
    return chat;
  }

  private render(switched: boolean): void {
    const chat = this.current;
    this.renderChatList(chat);

    const previousScroll = this.transcript.scrollTop;
    const atEnd =
      this.transcript.scrollHeight -
        this.transcript.clientHeight -
        previousScroll <
      24;
    const selection = document.getSelection();
    const selecting =
      !!selection?.anchorNode &&
      !selection.isCollapsed &&
      this.transcript.contains(selection.anchorNode);
    this.renderTranscript(chat);
    this.renderSide(chat);
    this.renderFileNotes();
    this.excerptLinks = this.excerptLinks.filter(
      ({ button }) => button.isConnected,
    );
    this.renderApprovals();
    const jobs = chat?.turns.flatMap(({ jobs }) => jobs) ?? [];
    renderRunActivity(
      this.liveActivity,
      (this.codex ? this.runningJob() : undefined) ??
        jobs.findLast(
          ({ status, activity, steering }) =>
            (this.codex && status === 'queued') ||
            !!activity ||
            !!steering?.length,
        ),
    );
    this.renderSearch();
    this.renderDraftExcerpts();
    void this.refreshExcerptLinks();
    this.transcript.scrollTop = switched
      ? ((chat && this.scrollPositions.get(chat.id)) ??
        this.transcript.scrollHeight)
      : atEnd && !selecting
        ? this.transcript.scrollHeight
        : previousScroll;
    const draft = (chat && this.drafts.get(chat.id)) || '';
    if (this.input.value !== draft) this.input.value = draft;
    this.renderComposer();
  }

  private renderChatList(chat?: Conversation): void {
    const mainChats = this.chats.filter((conversation) => !conversation.source);
    const buttons = this.chatList.querySelectorAll<HTMLButtonElement>(
      ':scope > li > button',
    );
    if (
      buttons.length !== mainChats.length ||
      mainChats.some(
        (item, index) =>
          buttons[index]?.dataset.chatId !== item.id ||
          buttons[index]?.dataset.title !== item.title,
      )
    ) {
      this.chatMenu.close();
      this.discussionTreeSignature = '';
      this.chatList.replaceChildren(
        ...mainChats.map((conversation) => {
          const item = document.createElement('li');
          const button = this.chatRow(conversation);
          button.dataset.title = conversation.title;
          const toggle = () => {
            this.discussionRoot =
              this.discussionRoot === conversation.id
                ? undefined
                : conversation.id;
            this.renderChatList(this.current);
          };
          this.attachDiscussionHold(button, toggle);
          this.chatMenu.attach(
            button,
            () => [
              {
                label:
                  this.discussionRoot === conversation.id
                    ? 'Hide discussion tree'
                    : 'Show discussion tree',
                run: async () => toggle(),
              },
              {
                label: 'Delete chat',
                run: () => this.deleteChat(conversation),
              },
            ],
            'Hold to show discussions. Right-click or press Shift+F10 for chat options.',
          );
          item.append(button);
          return item;
        }),
      );
    }
    this.renderDiscussionTree();
    const mainId = chat && this.mainChat(chat).id;
    for (const button of this.chatList.querySelectorAll('button')) {
      if (
        button.dataset.chatId === mainId ||
        button.dataset.chatId === chat?.id
      )
        button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }

  private chatRow(chat: Conversation): HTMLButtonElement {
    const button = this.action(chat.title, async () => {
      this.reveal();
      this.fileSides.delete(chat.id);
      this.navigate(chat.id);
    });
    button.className = 'chat-row';
    button.dataset.chatId = chat.id;
    button.title = chat.title;
    const title = document.createElement('span');
    title.textContent = chat.title;
    button.replaceChildren(title);
    if (chat.fileSource) {
      const badge = document.createElement('small');
      badge.className = 'file-badge';
      badge.textContent = 'File';
      button.setAttribute('aria-label', chat.title + ' · File chat');
      button.append(badge);
    }
    return button;
  }

  private attachDiscussionHold(
    button: HTMLButtonElement,
    toggle: () => void,
  ): void {
    let press: { id: number; x: number; y: number; timer: number } | undefined;
    let held = false;
    const cancel = (event: PointerEvent) => {
      if (!press || press.id !== event.pointerId) return;
      window.clearTimeout(press.timer);
      press = undefined;
    };
    button.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      held = false;
      press = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timer: window.setTimeout(() => {
          press = undefined;
          if (!button.isConnected || !button.getClientRects().length) return;
          held = true;
          toggle();
        }, discussionHoldMs),
      };
    });
    button.addEventListener('pointermove', (event) => {
      if (
        press &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) >
          discussionHoldSlop
      )
        cancel(event);
    });
    button.addEventListener('pointerup', cancel);
    button.addEventListener('pointercancel', cancel);
    button.addEventListener('pointerleave', cancel);
    button.addEventListener('contextmenu', (event) => {
      if ((event as PointerEvent).pointerType === 'touch') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    });
    button.addEventListener(
      'click',
      (event) => {
        if (!held || event.detail === 0) return;
        held = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
  }

  private renderDiscussionTree(): void {
    const root = this.discussionRoot;
    const anchor = [
      ...this.chatList.querySelectorAll<HTMLButtonElement>(
        ':scope > li > button',
      ),
    ].find((button) => button.dataset.chatId === root);
    const children = new Map<string, Conversation[]>();
    if (anchor) {
      for (const chat of this.chats) {
        if (!chat.source) continue;
        const parent = chat.source.conversationId;
        const siblings = children.get(parent) ?? [];
        siblings.push(chat);
        children.set(parent, siblings);
      }
    }
    const renderBranch = (chats: Conversation[]): HTMLUListElement => {
      const list = document.createElement('ul');
      for (const chat of chats) {
        const item = document.createElement('li');
        item.append(this.chatRow(chat));
        const replies = children.get(chat.id);
        if (replies) item.append(renderBranch(replies));
        list.append(item);
      }
      return list;
    };
    const signature = JSON.stringify([
      root,
      [...children].map(([id, chats]) => [
        id,
        chats.map(({ id, title }) => [id, title]),
      ]),
    ]);
    if (this.discussionTreeSignature === signature) return;
    this.discussionTreeSignature = signature;
    const previous = this.chatList.querySelector('.discussion-tree');
    const focused = previous?.contains(document.activeElement)
      ? (document.activeElement as HTMLButtonElement).dataset.chatId
      : undefined;
    previous?.remove();
    if (!root || !anchor) return;
    const panel = document.createElement('div');
    panel.className = 'discussion-tree';
    const replies = children.get(root);
    if (replies) {
      const list = renderBranch(replies);
      list.setAttribute('aria-label', 'Discussion tree');
      panel.append(list);
    } else {
      const empty = document.createElement('p');
      empty.textContent = 'No linked discussions';
      empty.setAttribute('role', 'status');
      panel.append(empty);
    }
    anchor.after(panel);
    if (focused) {
      const row = [...panel.querySelectorAll('button')].find(
        (button) => button.dataset.chatId === focused,
      );
      (row ?? anchor).focus();
    }
  }

  private action(label: string, run: () => Promise<void>): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', async () => {
      button.disabled = true;
      this.error.hidden = true;
      try {
        await run();
      } catch (error) {
        this.showError(error);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  private linkedDiscussions(chatId: string, messageId: string): Conversation[] {
    return this.chats.filter(
      ({ source }) =>
        source?.conversationId === chatId && source.messageId === messageId,
    );
  }

  private renderTranscript(chat?: Conversation): void {
    const previous = new Map(
      [...this.transcript.children].map((node) => [
        (node as HTMLElement).dataset.row,
        node,
      ]),
    );
    let cursor = this.transcript.firstElementChild;
    const row = (name: string, data: unknown, create: () => HTMLElement) => {
      const key = (chat?.id ?? '') + ':' + name;
      const signature = JSON.stringify(data);
      const old = previous.get(key);
      let node = old;
      if (!node || this.transcriptSignatures.get(node) !== signature) {
        const created = create();
        created.dataset.row = key;
        this.transcriptSignatures.set(created, signature);
        if (old) {
          if (cursor === old) cursor = created;
          old.replaceWith(created);
        }
        node = created;
      }
      if (node === cursor) cursor = cursor.nextElementSibling;
      else this.transcript.insertBefore(node, cursor);
    };

    if (chat?.source) row('source', chat.source, () => this.renderSource(chat));
    if (chat?.fileSource)
      row('file', chat.fileSource, () =>
        this.renderFileSource(chat.fileSource!),
      );
    if (!chat?.turns.length)
      row('empty', null, () => {
        const empty = document.createElement('div');
        empty.className = 'chat-empty';
        const text = document.createElement('p');
        text.textContent = chat
          ? 'Send a message to start this conversation.'
          : 'Create a chat to get started.';
        empty.append(text);
        if (!chat)
          empty.append(this.action('Create chat', () => this.create()));
        return empty;
      });
    for (const turn of chat?.turns ?? []) {
      row(
        'question:' + turn.id,
        [
          turn.question,
          turn.revisions,
          turn.notes,
          turn.excerpts,
          turn.passages,
          turn.imageId,
          this.linkedDiscussions(chat!.id, turn.id).map(({ source }) => source),
        ],
        () => {
          const message = this.renderMessage(chat!, turn, 'You');
          if (turn.imageId) {
            const open = this.action('View image attachment', async () => {
              const image = document.createElement('img');
              image.className = 'chat-attachment-image';
              image.alt = 'Attached screenshot';
              image.src = await this.api.readChatImage(
                chat!.projectId,
                chat!.id,
                turn.id,
              );
              open.replaceWith(image);
            });
            message.append(open);
          }
          return message;
        },
      );
      for (const job of turn.jobs) {
        row(
          'job:' + job.id,
          [
            job,
            turn.question,
            turn.excerpts,
            turn.passages,
            this.available,
            turn.jobs.at(-1)?.id,
            this.linkedDiscussions(chat!.id, job.id).map(
              ({ source }) => source,
            ),
          ],
          () => this.renderJob(chat!, turn, job),
        );
      }
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
  }

  private async retry(
    chat: Conversation,
    job: ChatJob,
    settings?: RunSettings,
  ): Promise<void> {
    const moved = this.root !== job.cwd;
    if (
      moved &&
      !window.confirm(
        'Run this attempt in the new project folder?\n' + this.root,
      )
    )
      return;
    await this.api.retryChat(chat.projectId, chat.id, job.id, moved, settings);
  }

  private renderJob(
    chat: Conversation,
    turn: ChatTurn,
    job: ChatJob,
  ): HTMLElement {
    const live = job.status === 'queued' || job.status === 'running';
    const answer = this.renderMessage(
      chat,
      job,
      harnessLabels[job.runtime ?? 'demo'],
      job.status === 'queued'
        ? 'Queued…'
        : live
          ? 'Generating…'
          : 'No response saved.',
    );
    answer.dataset.status = job.status;
    if (job.status === 'interrupted' || job.status === 'failed') {
      const note = document.createElement('p');
      note.textContent = job.error ?? 'Response interrupted.';
      answer.append(note);
      if (this.available && turn.jobs.at(-1) === job) {
        answer.append(
          this.action('Retry response', async () => this.retry(chat, job)),
          this.action('Run with current settings', async () => {
            const settings = this.runSettings.selected();
            if (!settings)
              throw new Error('Select available run settings first.');
            await this.retry(chat, job, settings);
          }),
        );
      }
    }
    if (live)
      answer.append(
        this.action('Stop response', () =>
          this.api.stopChat(chat.projectId, job.id),
        ),
      );

    const record = document.createElement('details');
    const label = document.createElement('summary');
    const data = document.createElement('pre');
    label.textContent = 'Run context';
    record.open = this.openRecords.has(job.id);
    record.addEventListener('toggle', () => {
      if (record.open) this.openRecords.add(job.id);
      else this.openRecords.delete(job.id);
    });
    data.textContent = JSON.stringify(
      {
        cwd: job.cwd,
        runtime: job.runtime ?? 'demo',
        requestedSettings: job.settings ?? 'Unknown for this older run',
        effectiveSettings: job.effectiveSettings ?? 'Unavailable',

        status: job.status,
        requestId: job.requestId,
        retryOf: job.retryOf,
        threadId: job.threadId,
        turnId: job.turnId,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        question: turn.question,
        imageId: turn.imageId,
        excerpts: turn.excerpts ?? [],
        passages: turn.passages,
        fileSource: chat.fileSource,
        context: job.context ?? [],
        inputBudget: job.input && {
          usedBytes: job.input.usedBytes,
          limitBytes: job.input.limitBytes,
          omitted: job.input.omitted,
          lookupEnabled: job.input.lookupEnabled,
        },
        submittedAt: job.submittedAt,
      },
      null,
      2,
    );
    record.append(label, data);
    if (job.input) {
      record.append(
        this.contextDetail(
          job.submittedAt ? 'Submitted input' : 'Prepared input',
          job.submittedText ?? job.input.initialText,
        ),
      );
      if (job.input.lookupEnabled)
        record.append(
          this.contextDetail(
            'Notebook lookup results',
            JSON.stringify(job.lookups ?? [], null, 2),
          ),
        );
    } else {
      const legacy = document.createElement('p');
      legacy.textContent =
        'This older run has a context snapshot without an exact submitted input record.';
      record.append(legacy);
    }
    (answer.querySelector('.message-actions') ?? answer).append(record);
    if (!live && (job.activity || job.steering?.length)) {
      const activity = document.createElement('details');
      activity.className = 'run-activity';
      const body = document.createElement('div');
      body.className = 'activity-details';
      activity.append(document.createElement('summary'), body);
      renderRunActivity(activity, job);
      answer.append(activity);
    }
    return answer;
  }

  private renderApprovals(): void {
    const id = this.projectId;
    const approvals = this.approvals.filter(
      ({ chatId }) => chatId === this.current?.id,
    );
    const questions = this.questions.filter(
      ({ chatId }) => chatId === this.current?.id,
    );
    const signature = JSON.stringify([id, approvals, questions]);
    if (signature === this.approvalSignature) return;
    this.approvalSignature = signature;
    this.approvalPanel.replaceChildren();
    if (!id) return;
    for (const request of approvals) {
      const approval = this.message(
        'Approval requested · ' + request.kind,
        request.detail,
      );
      approval.append(
        this.action('Approve once', () =>
          this.api.decideApproval(id, request.id, true),
        ),
        this.action('Decline', () =>
          this.api.decideApproval(id, request.id, false),
        ),
      );
      this.approvalPanel.append(approval);
    }
    for (const request of questions) {
      const panel = this.message('Codex has a question', '');
      const collect: (() => [string, string])[] = [];
      for (const question of request.questions) {
        const label = document.createElement('label');
        label.className = 'run-question';
        label.textContent = question.header + ' · ' + question.question;
        const choices = document.createElement('select');
        const input = document.createElement('input');
        input.type = question.secret ? 'password' : 'text';
        input.maxLength = 4_000;
        input.placeholder = 'Enter an answer';
        if (question.options.length) {
          choices.add(new Option('Choose…', ''));
          question.options.forEach(({ label, description }, index) => {
            choices.add(
              new Option(
                description ? label + ' · ' + description : label,
                String(index),
              ),
            );
          });
          if (question.allowOther) choices.add(new Option('Other…', 'other'));
          label.append(choices);
        }
        if (question.allowOther) {
          label.append(input);
          input.hidden = !!question.options.length;
          choices.addEventListener('change', () => {
            input.hidden = choices.value !== 'other';
          });
        }
        collect.push(() => [
          question.id,
          input.hidden || !question.allowOther
            ? choices.value
              ? (question.options[Number(choices.value)]?.label ?? '')
              : ''
            : input.value,
        ]);
        panel.append(label);
      }
      panel.append(
        this.action('Submit answers', () =>
          this.api.answerQuestions(
            id,
            request.chatId,
            request.id,
            Object.fromEntries(collect.map((read) => read())),
          ),
        ),
        this.action('Dismiss', () =>
          this.api.answerQuestions(id, request.chatId, request.id, null),
        ),
      );
      this.approvalPanel.append(panel);
    }
  }

  private renderSearch(): void {
    this.results.replaceChildren();
    const query = this.search.value.trim().toLowerCase();
    const id = this.projectId;
    if (!query || !id) return;
    for (const chat of this.chats) {
      for (const turn of chat.turns) {
        const text = [
          ...[turn, ...turn.jobs].flatMap((message) => [
            ...revisionsOf(message).map((revision) => revision.text),
            ...('question' in message
              ? (message.excerpts ?? []).map((excerpt) => excerpt.text)
              : []),
            ...(message.notes ?? []).map((note) => note.text),
          ]),
        ].find((value) => value.toLowerCase().includes(query));
        if (text === undefined) continue;
        const item = document.createElement('li');
        const index = text.toLowerCase().indexOf(query);
        item.append(
          this.action(
            chat.title +
              ' · ' +
              text.slice(Math.max(0, index - 24), index + 65),
            async () => {
              this.reveal();
              this.navigate(chat.id);
            },
          ),
        );
        this.results.append(item);
        if (this.results.childElementCount === 20) return;
      }
    }
    if (!this.results.childElementCount) {
      const item = document.createElement('li');
      item.textContent = 'No matches in this project.';
      this.results.append(item);
    }
  }

  private renderFileNotes(): void {
    const signature = JSON.stringify(this.fileNotes);
    if (signature === this.fileNotesSignature) return;
    this.fileNotesSignature = signature;
    this.showNotes(this.fileNotes);
    this.notesHost.replaceChildren();
    if (!this.fileNotes.length) this.notesHost.textContent = 'No file notes.';
    for (const note of this.fileNotes) {
      const details = document.createElement('details');
      const title = document.createElement('summary');
      title.textContent = note.excerpt.path + ':' + note.excerpt.startLine;
      const body = document.createElement('p');
      body.textContent = note.text;
      details.append(title, this.renderSavedExcerpt(note.excerpt), body);
      this.notesHost.append(details);
    }
  }

  private renderFileSource(source: FileSource): HTMLElement {
    if (source.excerpt) return this.renderSavedExcerpt(source.excerpt);
    const card = document.createElement('p');
    card.className = 'discussion-source';
    card.textContent =
      'Saved file · ' + source.path + ' · Reads the current on-disk file';
    return card;
  }

  private renderSide(chat?: Conversation): void {
    const side = chat && (chat.source || this.fileSides.has(chat.id));
    const expanded = !!chat && this.expanded.has(chat.id);
    const parent =
      chat?.source &&
      this.chats.find(
        (candidate) => candidate.id === chat.source?.conversationId,
      );
    this.sideActions.hidden = !side;
    this.backButton.textContent = chat?.source
      ? 'Back to parent'
      : 'Back to file';
    this.expandButton.textContent = expanded ? 'Restore side chat' : 'Expand';
    this.parentChat.hidden = !parent || expanded;
    this.stage.dataset.side = String(!this.parentChat.hidden);
    if (!parent || expanded) {
      this.parentSignature = '';
      this.parentChat.replaceChildren();
      return;
    }
    const signature = JSON.stringify([
      parent,
      this.chats
        .filter((item) => item.source?.conversationId === parent.id)
        .map((item) => item.source),
    ]);
    if (signature === this.parentSignature) return;
    this.parentSignature = signature;
    const heading = document.createElement('h2');
    heading.textContent = parent.title;
    this.parentChat.replaceChildren(heading);
    if (parent.source) {
      const quote = document.createElement('blockquote');
      quote.append(renderRichText(parent.source.quote).root);
      this.parentChat.append(quote);
    }
    for (const turn of parent.turns) {
      this.parentChat.append(this.renderMessage(parent, turn, 'You', '', true));
      for (const job of turn.jobs) {
        this.parentChat.append(
          this.renderMessage(
            parent,
            job,
            harnessLabels[job.runtime ?? 'demo'],
            '',
            true,
          ),
        );
      }
    }
    this.parentChat.scrollTop = this.scrollPositions.get(parent.id) ?? 0;
  }

  private renderSource(chat: Conversation): HTMLElement {
    const source = chat.source!;
    const parent = this.chats.find((item) => item.id === source.conversationId);
    const message = parent && locateMessage(parent, source.messageId)?.message;
    const revision =
      message &&
      revisionsOf(message).find((item) => item.id === source.revisionId);
    const header = document.createElement('section');
    header.className = 'discussion-source';
    const heading = document.createElement('strong');
    heading.textContent = 'Discussion source';
    const quote = document.createElement('blockquote');
    quote.append(renderRichText(source.quote).root);
    header.append(heading, quote);
    if (revision) {
      const details = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = 'Source revision';
      const raw = document.createElement('pre');
      raw.textContent = revision.text;
      details.append(label, raw);
      header.append(details);
    }
    return header;
  }

  private renderMessage(
    chat: Conversation,
    message: ChatTurn | ChatJob,
    author: string,
    empty = '',
    preview = false,
  ): HTMLElement {
    const current = latestRevision(message);
    const address: MessageAddress = {
      conversationId: chat.id,
      messageId: message.id,
      revisionId: current.id,
    };
    const linked = this.linkedDiscussions(chat.id, message.id);
    const rich = renderRichText(current.text || empty, [
      ...linked.flatMap((item) =>
        item.source?.revisionId === current.id ? [item.source] : [],
      ),
      ...(message.notes ?? []).flatMap((note) =>
        note.passage?.revisionId === current.id ? [note.passage] : [],
      ),
    ]);
    const article = document.createElement('article');
    article.dataset.messageId = message.id;
    article.dataset.revisionId = current.id;
    article.dataset.role = 'question' in message ? 'user' : 'assistant';
    article.setAttribute(
      'aria-label',
      'question' in message ? 'Your message' : author + ' response',
    );
    article.append(rich.root);
    if ('question' in message) {
      for (const excerpt of message.excerpts ?? [])
        article.append(
          preview
            ? this.excerptCard(excerpt)
            : this.renderSavedExcerpt(excerpt),
        );
      for (const passage of message.passages ?? [])
        article.append(this.passageCard(passage));
      for (const passage of message.passages ?? [])
        article.append(this.passageCard(passage));
    }

    const marked = this.linkHighlights(
      rich,
      linked.filter((item) => item.source?.revisionId === current.id),
    );
    for (const discussion of linked) {
      if (marked.has(discussion.id)) continue;
      const source = discussion.source!;
      article.append(
        this.action(
          'Open discussion · ' +
            source.quote.slice(0, 48) +
            (source.revisionId === current.id ? '' : ' · earlier revision'),
          async () => this.navigate(discussion.id),
        ),
      );
    }
    for (const note of message.notes ?? []) {
      const section = document.createElement('section');
      section.className = 'chat-note';
      const label = document.createElement('strong');
      label.textContent =
        note.revisionId === current.id
          ? 'Your note'
          : 'Your note · earlier revision';
      section.append(label);
      if (note.passage) {
        const quote = document.createElement('blockquote');
        quote.append(renderRichText(note.passage.quote).root);
        section.append(quote);
      }
      section.append(renderRichText(note.text).root);
      article.append(section);
    }

    if ('status' in message && ['queued', 'running'].includes(message.status))
      return article;
    this.capturePassage.set(rich.root, (range) => {
      const span = rich.selection(range);
      if (!span) return;
      const quote = current.text.slice(span.start, span.end);
      if (!quote.trim() || quote.length > 12_000) return;
      return { ...address, ...span, quote };
    });
    if (!preview) {
      const menu = document.createElement('details');
      menu.className = 'message-actions';
      menu.open = this.openMenus.has(message.id);
      menu.addEventListener('toggle', () => {
        if (menu.open) this.openMenus.add(message.id);
        else this.openMenus.delete(message.id);
      });
      const label = document.createElement('summary');
      label.textContent = '⋯';
      label.setAttribute('aria-label', 'Message actions');
      label.title = 'Message actions';
      menu.append(
        label,
        this.action('Edit message', async () =>
          this.editMessage(chat.projectId, address, current.text),
        ),
        this.action('Add note', async () =>
          this.editMessage(chat.projectId, address),
        ),
        this.action('Revision history', async () =>
          this.showHistory(revisionsOf(message)),
        ),
      );
      article.append(menu);
    }
    return article;
  }

  private linkHighlights(
    rich: ReturnType<typeof renderRichText>,
    linked: Conversation[],
  ): Set<string> {
    const marked = new Set<string>();
    for (const mark of rich.root.querySelectorAll('mark')) {
      const span = rich.spanOf(mark);
      if (!span) continue;
      const options = linked.filter(
        ({ source }) =>
          source && source.start < span.end && source.end > span.start,
      );
      if (!options.length) continue;
      for (const option of options) marked.add(option.id);
      mark.tabIndex = 0;
      mark.setAttribute('role', 'button');
      mark.setAttribute('aria-label', 'Open linked discussion');
      const open = () => {
        if (options.length === 1) this.navigate(options[0]!.id);
        else {
          const { dialog, close } = this.dialog('Choose a discussion');
          for (const option of options)
            dialog.append(
              this.action(option.title, async () => {
                dialog.close();
                this.navigate(option.id);
              }),
            );
          dialog.append(close);
          dialog.showModal();
        }
      };
      mark.addEventListener('click', () => {
        if (document.getSelection()?.isCollapsed !== false) open();
      });
      mark.addEventListener('keydown', (event) => {
        if (
          event.defaultPrevented ||
          (event.key !== 'Enter' && event.key !== ' ')
        )
          return;
        event.preventDefault();
        open();
      });
    }
    return marked;
  }

  private dialog(title: string): {
    dialog: HTMLDialogElement;
    close: HTMLButtonElement;
  } {
    const dialog = document.createElement('dialog');
    dialog.className = 'message-dialog';
    dialog.setAttribute('aria-label', title);
    const heading = document.createElement('h2');
    heading.textContent = title;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.append(heading);
    document.body.append(dialog);
    return { dialog, close };
  }

  private editMessage(
    projectId: string,
    address: MessageAddress,
    value?: string,
    passage?: Passage,
  ): void {
    this.editText(
      passage
        ? 'Annotate passage'
        : value === undefined
          ? 'Add note'
          : 'Edit message',
      value ?? '',
      (text) =>
        value === undefined
          ? this.api.addMessageNote(projectId, address, text, passage)
          : this.api.reviseMessage(projectId, address, text),
      passage?.quote,
    );
  }

  private editText(
    title: string,
    value: string,
    apply: (text: string) => Promise<void>,
    quote?: string,
  ): void {
    const { dialog, close } = this.dialog(title);
    if (quote) {
      const source = document.createElement('blockquote');
      source.textContent = quote;
      dialog.append(source);
    }
    const input = document.createElement('textarea');
    input.setAttribute('aria-label', title);
    input.value = value;
    input.rows = 7;
    input.maxLength = 120_000;
    const error = document.createElement('p');
    error.setAttribute('role', 'alert');
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = 'Save';
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        await apply(input.value);
        dialog.close();
      } catch (failure) {
        error.textContent =
          failure instanceof Error ? failure.message : String(failure);
        save.disabled = false;
      }
    });
    dialog.append(input, error, save, close);
    dialog.showModal();
    input.focus();
  }

  private showHistory(revisions: MessageRevision[]): void {
    const { dialog, close } = this.dialog('Revision history');
    for (const [index, revision] of revisions.entries()) {
      const label = document.createElement('h3');
      label.textContent = 'Revision ' + (index + 1) + ' · ' + revision.author;
      const source = document.createElement('pre');
      source.textContent = revision.text;
      dialog.append(label, source);
    }
    dialog.append(close);
    dialog.showModal();
  }

  private message(author: string, text: string): HTMLElement {
    const article = document.createElement('article');
    const heading = document.createElement('strong');
    const body = document.createElement('p');
    heading.textContent = author;
    body.textContent = text;
    article.append(heading, body);
    return article;
  }

  private contextDetail(label: string, text: string): HTMLDetailsElement {
    const detail = document.createElement('details');
    const heading = document.createElement('summary');
    heading.textContent = label;
    const body = document.createElement('pre');
    body.textContent = text;
    detail.append(heading, body);
    return detail;
  }

  private async previewContext(): Promise<void> {
    const projectId = this.projectId;
    const chat = this.current;
    if (!projectId || !chat || this.previewButton.disabled) return;
    const settings = this.runSettings.selected();
    if (!settings) return;
    const question = this.input.value;
    const excerpts = this.draftExcerpts.get(chat.id) ?? noExcerpts;
    const passages = this.draftPassages.get(chat.id) ?? noPassages;
    const lookupEnabled = this.lookupDrafts.has(chat.id);
    const { dialog, close } = this.dialog('Context preview');
    const info = document.createElement('p');
    info.setAttribute('role', 'status');
    info.textContent = 'Preparing context…';
    dialog.append(info, close);
    dialog.showModal();
    try {
      const preview = await this.api.previewContext(
        projectId,
        chat.id,
        question,
        excerpts,
        passages,
        {
          lookupEnabled,
          settings,
          skillIds: this.skills.selection(chat.id).map(({ id }) => id),
        },
      );
      if (!dialog.open) return;
      this.showContextPreview(dialog, info, preview);
      const skills = this.skills.selection(chat.id);
      if (skills.length)
        dialog.append(
          this.contextDetail(
            'Explicit skill input',
            skills.map(({ name }) => '$' + name).join('\\n'),
          ),
        );

      const send = this.action('Send reviewed input', async () => {
        if (this.projectId !== projectId || this.current?.id !== chat.id)
          throw new Error('The selected chat changed. Open a new preview.');
        dialog.close();
        await this.send(preview.previewId);
      });
      dialog.append(send);
    } catch (error) {
      info.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private showContextPreview(
    dialog: HTMLDialogElement,
    info: HTMLElement,
    preview: ContextPreview,
  ): void {
    info.textContent =
      preview.usedBytes.toLocaleString() +
      ' of ' +
      preview.limitBytes.toLocaleString() +
      ' bytes · ' +
      preview.context.length +
      ' history entries · ' +
      preview.omitted.length +
      ' entries with omitted text.';
    const details = document.createElement('p');
    details.textContent =
      'Working directory: ' +
      preview.cwd +
      (preview.lookupEnabled
        ? ' · Notebook lookup enabled'
        : ' · Notebook lookup off');
    if (preview.settings) {
      const { harness, mode, model, effort } = preview.settings;
      const settings = document.createElement('p');
      settings.textContent = [harness, mode, model, effort]
        .filter(Boolean)
        .join(' · ');
      dialog.append(settings);
    }
    const input = this.contextDetail('Initial input', preview.initialText);
    input.open = true;
    dialog.append(details, input);
    if (preview.omitted.length)
      dialog.append(
        this.contextDetail(
          'Omitted turns and revisions',
          JSON.stringify(preview.omitted, null, 2),
        ),
      );
  }

  private async showIntegrations(): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    this.runSettings.close();
    const { dialog, close } = this.dialog('Codex integrations');
    const body = document.createElement('div');
    body.textContent = 'Checking the Linux host…';
    dialog.append(body, close);
    dialog.showModal();
    try {
      const inventory = await this.api.integrationInventory(projectId);
      if (!dialog.open) return;
      const account = document.createElement('p');
      account.textContent =
        inventory.signIn === 'signedIn'
          ? 'Codex signed in'
          : inventory.signIn === 'required'
            ? 'Codex sign-in required'
            : 'Codex sign-in status unavailable';
      body.replaceChildren(account);
      for (const group of inventory.groups) {
        const heading = document.createElement('h3');
        heading.textContent = group.kind;
        const list = document.createElement('ul');
        for (const {
          name,
          configured,
          usable,
          signInRequired,
        } of group.entries) {
          const line = document.createElement('li');
          line.textContent =
            name +
            ' · ' +
            (configured ? 'Configured' : 'Reported') +
            ' · ' +
            (signInRequired ? 'Sign-in required · ' : '') +
            (usable ? 'Usable' : 'Disabled in scoped runs');
          list.append(line);
        }
        if (!group.entries.length || !group.verified) {
          const empty = document.createElement('li');
          empty.textContent = group.verified
            ? 'None reported.'
            : 'Catalog status unavailable.';
          list.append(empty);
        }
        body.append(heading, list);
      }
    } catch {
      body.textContent = 'Codex integration status is unavailable.';
    }
  }

  private runningJob(): ChatJob | undefined {
    return this.current?.turns
      .flatMap(({ jobs }) => jobs)
      .find(({ status }) => status === 'running');
  }

  private async steer(): Promise<void> {
    const chat = this.current;
    const job = this.runningJob();
    const turnId = job?.turnId;
    if (!chat || !job || !turnId || this.steerButton.disabled) return;
    const projectId = chat.projectId;
    const text = this.input.value;
    const skills = this.skills.selection(chat.id);
    this.submitting.add(projectId);
    this.error.hidden = true;
    this.skills.close();
    this.renderComposer();
    try {
      const result = await this.api.steerChat(
        projectId,
        chat.id,
        job.id,
        turnId,
        crypto.randomUUID(),
        text,
        skills.map(({ id }) => id),
      );
      if (result === 'accepted') {
        if (this.drafts.get(chat.id) === text) this.drafts.delete(chat.id);
        this.skills.clear(chat.id, skills);
        this.notices.set(chat.id, 'Steering accepted.');
      } else {
        this.notices.set(
          chat.id,
          'The turn ended before steering was accepted. Your draft is ready to send as a follow-up.',
        );
      }
    } catch (error) {
      if (this.projectId === projectId) this.showError(error);
    } finally {
      this.submitting.delete(projectId);
      if (this.projectId === projectId) await this.refresh(projectId);
    }
  }

  private renderComposer(): void {
    const id = this.projectId;
    this.runSettings.show(id, this.available);
    this.runSettings.selectChat(this.current?.id);
    const busy = this.chats.some((chat) =>
      chat.turns.some((turn) =>
        turn.jobs.some(
          (job) => job.status === 'running' || job.status === 'queued',
        ),
      ),
    );
    this.input.disabled = !this.current;
    this.skills.show(id, this.current?.id, this.available && this.codex);
    this.sendButton.textContent =
      busy && this.codex ? 'Queue for next turn' : 'Send';
    const running = this.runningJob();
    this.steerButton.hidden = !this.codex || !running;
    const hasAttachments =
      !!this.current &&
      !!(
        this.draftExcerpts.get(this.current.id)?.length ||
        this.draftPassages.get(this.current.id)?.length
      );
    this.steerButton.disabled =
      !this.available ||
      !running?.turnId ||
      !this.input.value.trim() ||
      hasAttachments ||
      Boolean(id && this.submitting.has(id));
    this.steerButton.title = hasAttachments
      ? 'Use the queue to send file excerpts or quoted passages.'
      : '';
    this.sendButton.disabled =
      !this.current ||
      !this.available ||
      Boolean(id && this.submitting.has(id)) ||
      !this.runSettings.selected() ||
      !this.input.value.trim();
    this.previewButton.disabled =
      this.sendButton.disabled || (busy && this.codex);
    this.lookup.disabled =
      !this.current ||
      !this.available ||
      Boolean(id && this.submitting.has(id));
    this.lookup.checked =
      !!this.current && this.lookupDrafts.has(this.current.id);
    this.status.textContent = !this.available
      ? 'Locate the project folder to send messages.'
      : ((this.current && this.notices.get(this.current.id)) ??
        (busy ? 'Response in progress.' : ''));
  }

  private async create(): Promise<void> {
    const id = this.projectId;
    if (!id || this.newButton.disabled) return;
    this.newButton.disabled = true;
    this.error.hidden = true;
    try {
      const chat = await this.api.createChat(id);
      if (this.projectId === id) this.rememberScroll();
      this.activeChat.set(id, chat.id);
      if (this.projectId === id) {
        await this.refresh(id);
        if (this.projectId === id) {
          this.reveal();
          this.input.focus();
        }
      }
    } catch (error) {
      if (this.projectId === id) this.showError(error);
    } finally {
      this.newButton.disabled = false;
    }
  }

  private async send(previewId?: string): Promise<void> {
    const id = this.projectId;
    const chat = this.current;
    const question = this.input.value;
    const settings = this.runSettings.selected();
    if (!id || !chat || !settings || this.sendButton.disabled) return;
    this.runSettings.close();
    this.skills.close();
    const queueNext =
      this.codex &&
      previewId === undefined &&
      this.chats.some(({ turns }) =>
        turns.some(({ jobs }) =>
          jobs.some(
            ({ status }) => status === 'running' || status === 'queued',
          ),
        ),
      );
    const skills = this.skills.selection(chat.id);
    this.submitting.add(id);
    this.error.hidden = true;
    this.renderComposer();
    try {
      let request = this.requestIds.get(chat.id);
      const excerpts = this.draftExcerpts.get(chat.id) ?? noExcerpts;
      const passages = this.draftPassages.get(chat.id) ?? noPassages;
      const lookupEnabled = this.lookupDrafts.has(chat.id);
      if (
        request?.question !== question ||
        request?.excerpts !== excerpts ||
        request?.passages !== passages ||
        request?.lookupEnabled !== lookupEnabled ||
        request?.settings !== settings ||
        request?.skills !== skills ||
        request?.queueNext !== queueNext
      ) {
        request = {
          question,
          excerpts,
          passages,
          lookupEnabled,
          settings,
          skills,
          queueNext,
          id: crypto.randomUUID(),
        };
        this.requestIds.set(chat.id, request);
      }
      await this.api.sendChat(
        id,
        chat.id,
        question,
        request.id,
        excerpts,
        passages,
        {
          lookupEnabled,
          previewId,
          settings,
          queueNext,
          ...(skills.length ? { skillIds: skills.map(({ id }) => id) } : {}),
        },
      );
      this.requestIds.delete(chat.id);
      this.skills.clear(chat.id, skills);
      this.notices.set(
        chat.id,
        queueNext ? 'Follow-up queued.' : 'Message accepted.',
      );
      this.lookupDrafts.delete(chat.id);
      if (this.draftExcerpts.get(chat.id) === excerpts)
        this.draftExcerpts.delete(chat.id);
      if (this.draftPassages.get(chat.id) === passages)
        this.draftPassages.delete(chat.id);
      if (this.drafts.get(chat.id) === question) this.drafts.delete(chat.id);
    } catch (error) {
      if (this.projectId === id) this.showError(error);
    } finally {
      this.submitting.delete(id);
      if (this.projectId === id) await this.refresh(id);
    }
  }

  private showError(error: unknown): void {
    this.error.textContent =
      error instanceof Error ? error.message : String(error);
    this.error.hidden = false;
  }
}
