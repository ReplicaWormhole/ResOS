import type { ChatApi, ProjectSkill } from '../shared/notebook-api.js';

const noSkills: ProjectSkill[] = [];

export class SkillPicker {
  private readonly panel =
    document.querySelector<HTMLElement>('#skill-picker')!;
  private readonly chips =
    document.querySelector<HTMLElement>('#selected-skills')!;
  private readonly toggle =
    document.querySelector<HTMLButtonElement>('#chat-skills')!;
  private readonly selected = new Map<string, ProjectSkill[]>();
  private projectId?: string;
  private chatId?: string;
  private available = false;
  private catalog?: ProjectSkill[];
  private load = 0;

  constructor(
    private readonly api: ChatApi,
    private readonly input: HTMLTextAreaElement,
    private readonly changed: () => void,
  ) {
    this.toggle.addEventListener('click', () => {
      if (!this.panel.hidden) this.close();
      else void this.open('');
    });
    this.input.addEventListener('input', () => {
      const match = this.match();
      if (match && this.available) void this.open(match[1] ?? '');
      else this.close();
    });
    this.input.addEventListener('keydown', (event) => {
      if (this.panel.hidden) return;
      if (event.key === 'Escape') this.close();
      if (
        event.key === 'ArrowDown' ||
        (event.key === 'Enter' && !event.shiftKey && !event.isComposing)
      ) {
        event.preventDefault();
        this.panel
          .querySelector<HTMLButtonElement>('button:not(:disabled)')
          ?.focus();
      }
    });
    this.panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.close();
        this.input.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const options = [
          ...this.panel.querySelectorAll<HTMLButtonElement>(
            'button:not(:disabled)',
          ),
        ];
        const index = options.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const next = options[index + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next) {
          event.preventDefault();
          next.focus();
        }
      }
    });
  }

  show(
    projectId: string | undefined,
    chatId: string | undefined,
    available: boolean,
  ) {
    this.toggle.hidden = !available || !chatId;
    if (
      this.projectId !== projectId ||
      this.chatId !== chatId ||
      this.available !== available
    ) {
      this.close();
      this.projectId = projectId;
      this.chatId = chatId;
      this.available = available;
      this.renderChips();
    }
  }

  selection(chatId: string): ProjectSkill[] {
    return this.selected.get(chatId) ?? noSkills;
  }

  clear(chatId: string, previous?: ProjectSkill[]) {
    if (!previous || this.selected.get(chatId) === previous)
      this.selected.delete(chatId);
    if (this.chatId === chatId) this.renderChips();
  }

  close() {
    this.panel.hidden = true;
    this.toggle.setAttribute('aria-expanded', 'false');
    this.catalog = undefined;
    this.load++;
  }

  private match() {
    return this.input.value
      .slice(0, this.input.selectionStart)
      .match(/(?:^|\s)\$([\w-]*)$/);
  }

  private async open(query: string) {
    const project = this.projectId;
    if (!project || !this.chatId || !this.available) return;
    const wasOpen = !this.panel.hidden;
    this.panel.hidden = false;
    this.toggle.setAttribute('aria-expanded', 'true');
    if (this.catalog) {
      this.render(query);
      return;
    }
    if (wasOpen) return;
    const load = ++this.load;
    this.panel.textContent = 'Loading project skills…';
    try {
      const catalog = await this.api.listSkills(project);
      if (this.load !== load) return;
      this.catalog = catalog;
      this.render(this.match()?.[1] ?? query);
    } catch {
      if (this.load === load)
        this.panel.textContent = 'The project skill catalog is unavailable.';
    }
  }

  private render(query: string) {
    const chatId = this.chatId!;
    const attached = this.selection(chatId);
    this.panel.replaceChildren();
    for (const skill of (this.catalog ?? []).filter(({ name, description }) =>
      (name + '\n' + description).toLowerCase().includes(query.toLowerCase()),
    )) {
      const button = document.createElement('button');
      button.type = 'button';
      button.disabled =
        !skill.enabled ||
        attached.length >= 5 ||
        attached.some(({ id }) => id === skill.id);
      const title = document.createElement('strong');
      title.textContent =
        '$' + skill.name + (skill.enabled ? '' : ' · Unavailable');
      const description = document.createElement('span');
      description.textContent = skill.description;
      button.append(title, description);
      button.addEventListener('click', () => {
        this.selected.set(chatId, [...attached, skill]);
        const match = this.match();
        if (match) {
          const end = this.input.selectionStart;
          this.input.setRangeText(
            '',
            end - (match[1]?.length ?? 0) - 1,
            end,
            'end',
          );
        }
        this.close();
        this.renderChips();
        this.changed();
        this.input.focus();
      });
      this.panel.append(button);
    }
    if (!this.panel.hasChildNodes())
      this.panel.textContent = 'No matching skills.';
  }

  private renderChips() {
    this.chips.replaceChildren();
    if (!this.chatId) return;
    const chatId = this.chatId;
    for (const skill of this.selection(chatId)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.textContent = '$' + skill.name + ' ×';
      chip.setAttribute('aria-label', 'Remove skill ' + skill.name);
      chip.addEventListener('click', () => {
        this.selected.set(
          chatId,
          this.selection(chatId).filter(({ id }) => id !== skill.id),
        );
        this.renderChips();
        this.input.focus();
      });
      this.chips.append(chip);
    }
  }
}
