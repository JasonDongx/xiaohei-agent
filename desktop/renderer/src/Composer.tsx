import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from 'react';
import {
  CONTEXT_LIMIT_OPTIONS,
  contextLimitLabel,
  effortLabel,
  effortLevelsFor,
  groupModelRefsByProvider,
  modelOptionLabel,
  shortModelName,
  type EffortLevel,
} from '../../../src/model-config.ts';
import type { ApprovalMode, ImageAttachment, SkillView, WorkspaceView } from '../../../src/desktop/protocol.ts';
import { Icon } from './Icon.tsx';
import { platformKeys } from './platform-keys.ts';
import { ImageLightbox } from './ImageLightbox.tsx';
import { fromAttachment, fileFromAttachment, imageFilesFrom, MAX_IMAGES, prepareImage, toAttachment, type PendingImage } from './paste-image.ts';
import { Picker, type PickerOption } from './Picker.tsx';
import { addQuote, quotesFromText, withQuotes } from './quote.ts';
import { applySkill, matchSkills, slashToken } from './skill-menu.ts';
import { applyMention, atToken, matchMentions, type MentionAgent } from './mention-menu.ts';
import { agentLogos, commanderLogo } from './agent-logos.ts';
import { findSkillMention, hoistSkillMention } from '../../../src/skill-mention.ts';
import { workspaceLabels } from './workspace-labels.ts';

/** 排在后面、等这一轮做完再发的一条消息。 */
export type QueuedMessage = { id: string; text: string; images?: ImageAttachment[] };

/** 运行中发出去的两种方式：插进当前任务，或者排队等这一轮做完。 */
type RunningMode = 'steer' | 'queue';

type ComposerProps = {
  enabled: boolean;
  /** 当前打开的是哪个会话。没发出去的文字按它分开放，切换会话不串也不丢；不传时全算同一个草稿位。 */
  sessionKey?: string | null;
  /** 当前会话正在跑：Enter 发出的是插话，停止按钮可用。 */
  running: boolean;
  /** 指挥官模式：输入框一直能发，运行中发出去的也直接插进当前这一轮，不排队、不显示停止按钮。 */
  steerOnly?: boolean;
  /** 同时在跑的会话到了上限时，这里不能提问，显示原因。 */
  lockedReason?: string;
  /** 当前会话模型，「来源/模型 id」。 */
  modelId: string;
  /** 设置里勾选的模型。为空或没有 onSelectModel（浏览器预览）时只显示当前模型名。 */
  models: string[];
  /** 「来源/模型 id」→ 模型倍率（0.08X 这样的），显示在模型名后面；还没拉到列表时为空。 */
  costRatios?: Record<string, string>;
  /** 供应商 id → 显示名，模型菜单按供应商分组时当标题。 */
  providerNames?: Record<string, string>;
  onSelectModel?(ref: string): void;
  /** 当前模型的思考强度。为 null 或没有 onSelectEffort（浏览器预览）时不显示。 */
  effort: EffortLevel | null;
  onSelectEffort?(level: EffortLevel): void;
  /** 当前模型记住的上下文上限（token 数，0 = 不限）。为 null 或没有 onSelectContextLimit（浏览器预览）时不显示。 */
  contextLimit: number | null;
  onSelectContextLimit?(limit: number): void;
  /** 确认模式，所有会话共用。还没读到时为 null。 */
  approvalMode: ApprovalMode | null;
  onSelectApprovalMode?(mode: ApprovalMode): void;
  scopeLabel: string;
  hasWorkspace: boolean;
  /** 当前空间是「指挥官」（指挥官草稿或指挥官会话）：空间胶囊前显示指挥官 logo。 */
  commanderScope?: boolean;
  /** 仓库当前的 git 分支，显示在仓库名旁边；自由对话、不是 git 仓库、HEAD 分离时为 null。 */
  branch?: string | null;
  /** 还没发过问时可以换项目空间：某个仓库、「指挥官」，或者自由对话（null）。不传时只显示当前空间。 */
  scopePicker?: {
    workspaces: WorkspaceView[];
    selectedId: string | null;
    /** 当前选的是「指挥官」这个特殊空间（不是仓库，也不是自由对话）。 */
    commanderSelected?: boolean;
    onSelect(workspaceId: string | null): void;
    /** 在下拉里选了「指挥官」：进指挥官草稿。 */
    onSelectCommander?(): void;
    /** 「添加仓库…」：选目录、绑定后直接选上。 */
    onAdd(): void;
  };
  /** 划词「引用」「追问」要加到输入框顶部的文字，会变成一张引用卡片。不动输入框里的字；取走后要通知 onQuoteTaken。 */
  quote?: { text: string; nonce: number } | null;
  onQuoteTaken?(): void;
  /** 截图工具条点「发给小黑」带过来的图；nonce 变了才加。 */
  incomingImage?: { image: ImageAttachment; nonce: number } | null;
  /** 点提问气泡下的「编辑」：把那条消息放回输入框，引用拆回卡片、图还原成预览。取走后要通知 onEditTaken。 */
  edit?: { text: string; images?: ImageAttachment[]; nonce: number } | null;
  onEditTaken?(): void;
  /** 打「/」时取这个空间能调用的 skill。不传就没有 skill 菜单。 */
  loadSkills?(): Promise<SkillView[]>;
  onSend(message: string, images?: ImageAttachment[]): Promise<void>;
  /** 运行中补充一句，可以带图。返回 false 表示没发出去，输入框恢复原文和图。 */
  onSteer(message: string, images?: ImageAttachment[]): Promise<boolean>;
  /** 运行中「做完再发」：排到队尾。 */
  onQueue(message: string, images?: ImageAttachment[]): void;
  /** 这个会话排着的消息，按发送顺序。 */
  queue: QueuedMessage[];
  /** 没在跑时手动发排队的一条（上一轮被停掉或失败，排队的不会自动发）。 */
  onSendQueued(id: string): void;
  onRemoveQueued(id: string): void;
  onStop(): void;
  /** 输入框里打 @ 时列出的 worker（派单给小黑 / Claude Code / Codex）。不传就没有 @ 菜单。 */
  mentionAgents?: MentionAgent[];
  /** 空输入框时的占位字；不传用默认的那句。 */
  placeholder?: string;
};

/** 按会话暂存的草稿：切走时收起来，切回来原样放回输入框。 */
type ComposerDraft = {
  message: string;
  pickedSkill: string | null;
  quotes: string[];
  images: PendingImage[];
};

const MIN_HEIGHT = 44;
const MAX_HEIGHT = 200;
/** 空间下拉里「自由对话」的取值；仓库用它的 id。 */
const FREE_SCOPE = '';
/** 空间下拉里「指挥官」的取值：不是仓库，也不是自由对话。 */
const COMMANDER_SCOPE = '__commander__';
/** 输入框上只显示短名，展开下拉才看得到说明。 */
const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = { manual: '手动', auto: '自动', full: '全自动' };
const APPROVAL_MODE_OPTIONS: PickerOption<ApprovalMode>[] = [
  { value: 'manual', label: APPROVAL_MODE_LABELS.manual, hint: '每一步都先问你' },
  { value: 'auto', label: APPROVAL_MODE_LABELS.auto, hint: '改文件不问，命令先审查，危险的才问你' },
  { value: 'full', label: APPROVAL_MODE_LABELS.full, hint: '除了含密钥、登录态的路径，都不问' },
];

export function Composer(props: ComposerProps) {
  const scopeNames = useMemo(() => workspaceLabels(props.scopePicker?.workspaces ?? []), [props.scopePicker?.workspaces]);
  const [message, setMessage] = useState('');
  // 从菜单选中的 skill：留在输入框原处，发送前才挪到开头（skill 只有写在开头才会展开）。
  // 记下来是为了只认用户真选过的那个 `/名字`，粘贴进来的文字里碰巧有 `/xxx` 不会被当成调用。
  const [pickedSkill, setPickedSkill] = useState<string | null>(null);
  const skillHighlightRef = useRef<HTMLDivElement>(null);
  // 输入框出滚动条时右边要多让出这条的宽度，高亮层才和里面换行在同一列。
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  // 划词引用的卡片，贴在输入框顶部；发送时才和输入框里的话拼成一条消息。
  const [quotes, setQuotes] = useState<string[]>([]);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [pasteError, setPasteError] = useState('');
  // 点开预览的那张图，只存 id：图被移除或发出去后预览跟着消失。
  const [previewId, setPreviewId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const steerOnly = Boolean(props.steerOnly);
  const locked = Boolean(props.lockedReason);
  const editable = props.enabled && !locked;
  // 正在压缩的图计数；大于 0 时不能发，否则会漏掉还在处理的粘贴。
  const preparingRef = useRef(0);
  const [preparing, setPreparing] = useState(0);
  const lastQuoteNonce = useRef<number | null>(null);
  const lastImageNonce = useRef<number | null>(null);
  const lastEditNonce = useRef<number | null>(null);

  // 没发出去的文字、引用和图按会话各存一份：在 A 里打了一半切到 B 看一眼，B 不带着 A 的字，切回 A 也还在。
  // 渲染期直接换（不先画一帧上一个会话的内容，React 会丢掉这次渲染拿新状态重来）。
  const sessionKey = props.sessionKey ?? '';
  const drafts = useRef(new Map<string, ComposerDraft>());
  const [draftKey, setDraftKey] = useState(sessionKey);
  if (draftKey !== sessionKey) {
    drafts.current.set(draftKey, { message, pickedSkill, quotes, images });
    const restored = drafts.current.get(sessionKey);
    setDraftKey(sessionKey);
    setMessage(restored?.message ?? '');
    setPickedSkill(restored?.pickedSkill ?? null);
    setQuotes(restored?.quotes ?? []);
    setImages(restored?.images ?? []);
    setPasteError('');
    setPreviewId(null);
  }

  // skill 菜单：光标在 `/xxx` 里（开头或句中）、输入框有焦点时弹。Esc 收起后，等这段 `/xxx` 删掉或光标离开才会再弹。
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  /** null 是还在读。 */
  const [skills, setSkills] = useState<SkillView[] | null>(null);
  const [skillsError, setSkillsError] = useState('');
  const [activeSkill, setActiveSkill] = useState(0);
  const skillMenuRef = useRef<HTMLDivElement>(null);
  const skillMenuId = useId();
  const token = props.loadSkills && editable && focused ? slashToken(message, caret) : null;
  const query = token ? token.query : null;
  const skillMenuOpen = query !== null && !dismissed;
  // 输入框里已经选过的 skill：跟着文本走，用户删掉或改掉名字就不标了。
  const skillMention = pickedSkill ? findSkillMention(message, [pickedSkill]) : null;
  const matches = skillMenuOpen && skills ? matchSkills(skills, query) : [];
  const active = Math.min(activeSkill, Math.max(0, matches.length - 1));
  // 调用方每次渲染都可能传一个新函数，放 ref 里：只在菜单弹出时取一次，回复流式刷新时不重取。
  const loadSkillsRef = useRef(props.loadSkills);
  loadSkillsRef.current = props.loadSkills;

  // 每次弹出都现取：刚装的 skill、换了空间都不用刷新。
  useEffect(() => {
    const loadSkills = loadSkillsRef.current;
    if (!skillMenuOpen || !loadSkills) return;
    let cancelled = false;
    setSkills(null);
    setSkillsError('');
    loadSkills().then(
      (list) => {
        if (!cancelled) setSkills(list);
      },
      (caught: unknown) => {
        if (cancelled) return;
        setSkills([]);
        setSkillsError(caught instanceof Error ? caught.message : String(caught));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [skillMenuOpen]);

  useEffect(() => {
    if (query === null) setDismissed(false);
    setActiveSkill(0);
  }, [query]);

  // 键盘走到的项滚进菜单可见区。只动菜单自己的 scrollTop，不牵动会话区的滚动。
  useEffect(() => {
    const menu = skillMenuRef.current;
    const item = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !item) return;
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
    }
  }, [active, matches.length]);

  // @ 菜单：打 @ 时列四个 worker（派单用）。skill 菜单开着时不弹，两个菜单不抢。
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [activeMention, setActiveMention] = useState(0);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const mentionMenuId = useId();
  const mentionToken =
    props.mentionAgents && editable && focused && !skillMenuOpen ? atToken(message, caret) : null;
  const mentionQuery = mentionToken ? mentionToken.query : null;
  const mentionMenuOpen = mentionQuery !== null && !mentionDismissed;
  const mentionMatches =
    mentionMenuOpen && props.mentionAgents ? matchMentions(props.mentionAgents, mentionQuery) : [];
  const activeMentionIndex = Math.min(activeMention, Math.max(0, mentionMatches.length - 1));

  useEffect(() => {
    if (mentionQuery === null) setMentionDismissed(false);
    setActiveMention(0);
  }, [mentionQuery]);

  useEffect(() => {
    const menu = mentionMenuRef.current;
    const item = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !item) return;
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
    }
  }, [activeMentionIndex, mentionMatches.length]);

  function pickMention(name: string) {
    const next = applyMention(message, name, caret);
    setMessage(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(next.caret, next.caret);
    });
  }

  function onMentionMenuKey(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
      return true;
    };
    if (event.key === 'Escape') {
      setMentionDismissed(true);
      return handled();
    }
    if (mentionMatches.length === 0) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const step = event.key === 'ArrowUp' ? -1 : 1;
      setActiveMention((activeMentionIndex + step + mentionMatches.length) % mentionMatches.length);
      return handled();
    }
    const picked = mentionMatches[activeMentionIndex];
    if (event.key === 'Tab' && !event.shiftKey) {
      pickMention(picked.name);
      return handled();
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      pickMention(picked.name);
      return handled();
    }
    return false;
  }

  function pickSkill(name: string) {
    const next = applySkill(message, name, caret);
    setMessage(next.text);
    setCaret(next.caret);
    setPickedSkill(name);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(next.caret, next.caret);
    });
  }

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.max(MIN_HEIGHT, Math.min(textarea.scrollHeight, MAX_HEIGHT))}px`;
    setScrollbarWidth(textarea.offsetWidth - textarea.clientWidth);
    syncHighlightScroll();
  }, [message, pickedSkill]);

  const quote = props.quote;
  const onQuoteTaken = props.onQuoteTaken;
  useEffect(() => {
    if (!quote) return;
    // 开发模式下 StrictMode 会把 effect 跑两遍，按 nonce 去重，同一段引用只加一次。
    if (lastQuoteNonce.current === quote.nonce) return;
    lastQuoteNonce.current = quote.nonce;
    setQuotes((current) => addQuote(current, quote.text));
    onQuoteTaken?.();
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea || textarea.disabled) return;
      // 光标回到输入框末尾，接着写问题。
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }, [quote?.nonce]);

  const incomingImage = props.incomingImage;
  useEffect(() => {
    if (!incomingImage) return;
    // 开发模式下 StrictMode 会把 effect 跑两遍，按 nonce 去重，同一张图只加一次。
    if (lastImageNonce.current === incomingImage.nonce) return;
    lastImageNonce.current = incomingImage.nonce;
    preparingRef.current += 1;
    setPreparing(preparingRef.current);
    void (async () => {
      try {
        // 截图是原始分辨率的 PNG，和粘贴一样先压到能发出去的尺寸。
        const image = await prepareImage(fileFromAttachment(incomingImage.image));
        setImages((current) => {
          if (current.length >= MAX_IMAGES) {
            URL.revokeObjectURL(image.url);
            setPasteError(`最多 ${MAX_IMAGES} 张图`);
            return current;
          }
          return [...current, image];
        });
      } catch (caught) {
        setPasteError(caught instanceof Error ? caught.message : '这张图读不出来');
      } finally {
        preparingRef.current -= 1;
        setPreparing(preparingRef.current);
      }
    })();
  }, [incomingImage?.nonce]);

  const edit = props.edit;
  const onEditTaken = props.onEditTaken;
  useEffect(() => {
    if (!edit) return;
    // 开发模式下 StrictMode 会把 effect 跑两遍，按 nonce 去重，同一条消息只放回一次。
    if (lastEditNonce.current === edit.nonce) return;
    lastEditNonce.current = edit.nonce;
    restoreIntoComposer(edit.text, edit.images);
    onEditTaken?.();
  }, [edit?.nonce]);

  async function submit(event?: FormEvent, mode: RunningMode = 'steer') {
    event?.preventDefault();
    const text = message.trim();
    // 图还在压缩时等一等，此时发送会把没处理好的图丢掉。
    if (preparingRef.current > 0) return;
    if ((!text && images.length === 0 && quotes.length === 0) || !editable) return;
    const attachments = images.map(toAttachment);
    const sentQuotes = quotes;
    // 句中选中的 `/名字` 先挪到开头，再拼引用：引用块不能挤到 skill 前面。
    const value = withQuotes(pickedSkill ? hoistSkillMention(text, pickedSkill) : text, sentQuotes);
    if (props.running && mode === 'queue' && !steerOnly) {
      // 排队只存 base64，预览用不上了，直接释放。
      setMessage('');
      setQuotes([]);
      clearImages();
      setPasteError('');
      setPickedSkill(null);
      props.onQueue(value, attachments.length > 0 ? attachments : undefined);
      return;
    }
    if (props.running) {
      // 先清空输入框，发失败再放回去。图的 blob URL 要等确定发出去了再释放，否则放回来的预览是坏的。
      const sent = images;
      setMessage('');
      setQuotes([]);
      setImages([]);
      setPasteError('');
      const ok = await props.onSteer(value, attachments.length > 0 ? attachments : undefined);
      if (ok) {
        setPickedSkill(null);
        for (const image of sent) URL.revokeObjectURL(image.url);
      } else {
        // 等请求的这一会儿又打了字、又引了别的，就接在后面，不覆盖。
        setMessage((current) => (current ? `${text}\n${current}` : text));
        setQuotes((current) => [...sentQuotes, ...current.filter((item) => !sentQuotes.includes(item))]);
        setImages((current) => [...sent, ...current]);
      }
      return;
    }
    setMessage('');
    setQuotes([]);
    clearImages();
    setPasteError('');
    setPickedSkill(null);
    await props.onSend(value, attachments.length > 0 ? attachments : undefined);
  }

  /** 高亮层跟着输入框一起滚：两层的滚动条位置对不上，skill 的底色就漂了。 */
  function syncHighlightScroll() {
    const textarea = textareaRef.current;
    const layer = skillHighlightRef.current;
    if (!textarea || !layer) return;
    layer.style.transform = `translateY(${-textarea.scrollTop}px)`;
  }

  /** 粘贴进来的图：压缩后挂到预览区。 */
  async function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!editable) return;
    const files = imageFilesFrom(event.clipboardData);
    if (files.length === 0) return;
    // 有图就不要把图片文件当成文本塞进输入框。
    event.preventDefault();
    setPasteError('');
    const room = MAX_IMAGES - images.length - preparingRef.current;
    if (room <= 0) {
      setPasteError(`最多 ${MAX_IMAGES} 张图`);
      return;
    }
    const batch = files.slice(0, room);
    if (files.length > room) setPasteError(`最多 ${MAX_IMAGES} 张图，多的已经略过`);
    preparingRef.current += batch.length;
    setPreparing(preparingRef.current);
    for (const file of batch) {
      try {
        const image = await prepareImage(file);
        setImages((current) => [...current, image]);
      } catch (caught) {
        setPasteError(caught instanceof Error ? caught.message : '这张图读不出来');
      } finally {
        preparingRef.current -= 1;
        setPreparing(preparingRef.current);
      }
    }
  }

  function closePreview() {
    setPreviewId(null);
    // 关掉后光标回到输入框，接着打字。
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function removeImage(id: string) {
    setImages((current) => {
      const target = current.find((image) => image.id === id);
      // 预览用的是 blob URL，不用了要释放。
      if (target) URL.revokeObjectURL(target.url);
      return current.filter((image) => image.id !== id);
    });
  }

  function removeQuote(text: string) {
    setQuotes((current) => current.filter((item) => item !== text));
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function clearImages() {
    setImages((current) => {
      for (const image of current) URL.revokeObjectURL(image.url);
      return [];
    });
  }

  /**
   * 把一条已经拼好的消息放回输入框：引用拆回卡片，带 skill 的留在开头，图还原成预览。
   * 输入框里已有的字和图不丢，放回来的接在后面。点排队卡片的「改一下」和点提问气泡的「编辑」都走这里。
   */
  function restoreIntoComposer(text: string, attachments?: readonly ImageAttachment[]) {
    // 拼好的整条消息：引用拆回卡片，剩下的话回输入框。
    const restoredText = quotesFromText(text);
    // 带 skill 的消息：skill 得留在开头才会被展开，输入框里已经有字时把它提到最前面。
    const restoredSkill = /^\/(?:skill:)?([^\s/:]+)(?:\s|$)/.exec(restoredText.text)?.[1] ?? null;
    if (restoredText.text) {
      setMessage((current) => {
        if (!current.trim()) return restoredText.text;
        // 连点两下「编辑」「改一下」：输入框里已经是这句话，不再接一遍。
        if (current.trim() === restoredText.text) return current;
        return restoredSkill
          ? hoistSkillMention(`${current}\n${restoredText.text}`, restoredSkill)
          : `${current}\n${restoredText.text}`;
      });
    }
    setPickedSkill((current) => restoredSkill ?? current);
    if (restoredText.quotes.length > 0) setQuotes((current) => restoredText.quotes.reduce(addQuote, current));
    // 同一张图已经在输入框里（连点两下）就不再放一份。
    const existing = new Set(images.map((image) => image.data));
    const restored = (attachments ?? []).map(fromAttachment).filter((image) => !existing.has(image.data));
    const room = Math.max(0, MAX_IMAGES - images.length - preparingRef.current);
    if (restored.length > room) setPasteError(`最多 ${MAX_IMAGES} 张图，多的已经略过`);
    if (restored.length > 0) setImages((current) => [...current, ...restored.slice(0, room)]);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea || textarea.disabled) return;
      // 光标放到末尾，接着改或直接回车重发。
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }

  /** 排队卡片上的「改一下」：从队里拿出来放回输入框。 */
  function editQueued(item: QueuedMessage) {
    props.onRemoveQueued(item.id);
    restoreIntoComposer(item.text, item.images);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (skillMenuOpen && !event.nativeEvent.isComposing && onSkillMenuKey(event)) return;
    if (mentionMenuOpen && !event.nativeEvent.isComposing && onMentionMenuKey(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      // 运行中 ⌥ Enter 是「做完再发」；没在跑时和 Enter 一样是发送。指挥官模式不排队，一律插进当前这一轮。
      void submit(undefined, !steerOnly && event.altKey ? 'queue' : 'steer');
    }
  }

  /** skill 菜单开着时的按键。处理了返回 true，其余照常交给输入框。 */
  function onSkillMenuKey(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    const handled = () => {
      event.preventDefault();
      // 别让会话区的上键监听、其它浮层的 Esc 监听也收到。
      event.stopPropagation();
      return true;
    };
    if (event.key === 'Escape') {
      setDismissed(true);
      return handled();
    }
    if (matches.length === 0) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const step = event.key === 'ArrowUp' ? -1 : 1;
      setActiveSkill((active + step + matches.length) % matches.length);
      return handled();
    }
    const picked = matches[active];
    if (event.key === 'Tab' && !event.shiftKey) {
      pickSkill(picked.name);
      return handled();
    }
    // 菜单开着时 Enter 只选中、不发送：名字打全了也一样，按 Enter 是在确认菜单里的这一项。
    // 句中的选完留在原位，发送前再挪到开头。
    if (event.key === 'Enter' && !event.shiftKey) {
      pickSkill(picked.name);
      return handled();
    }
    return false;
  }

  const previewImage = previewId ? images.find((image) => image.id === previewId) ?? null : null;
  const hasDraft = Boolean(message.trim()) || quotes.length > 0 || images.length > 0;

  const placeholder = !props.enabled
    ? '正在连接小黑…'
    : locked
      ? props.lockedReason
      : props.running && !steerOnly
        ? '补充说明或纠正方向，小黑在当前这步结束后会看到…'
        : (props.placeholder ?? '告诉小黑你想做什么…');

  return (
    <div className="composer-wrap">
      {props.queue.length > 0 ? (
        <div className="composer-queue" aria-label="排队的消息">
          <p className="composer-queue-head">
            {props.running ? '这一轮做完后依次发送' : '排队中，点「发送」接着做'}
          </p>
          <ul>
            {props.queue.map((item) => (
              <li className="composer-queue-item" key={item.id}>
                <Icon name="clock" />
                <span className="composer-queue-text" title={item.text}>{item.text || '（只有图）'}</span>
                {item.images?.length ? <span className="composer-queue-meta">{item.images.length} 张图</span> : null}
                {!props.running ? (
                  <button
                    type="button"
                    className="composer-queue-send"
                    disabled={!editable}
                    onClick={() => props.onSendQueued(item.id)}
                  >
                    发送
                  </button>
                ) : null}
                <button
                  type="button"
                  className="composer-queue-action"
                  title="放回输入框改一下"
                  aria-label="放回输入框改一下"
                  disabled={!editable}
                  onClick={() => editQueued(item)}
                >
                  <Icon name="pencil" />
                </button>
                <button
                  type="button"
                  className="composer-queue-action"
                  title="不发了"
                  aria-label="不发了"
                  onClick={() => props.onRemoveQueued(item.id)}
                >
                  <Icon name="close" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <form className="composer" onSubmit={(event) => void submit(event)}>
        {quotes.length > 0 ? (
          <ul className="composer-quotes" aria-label="引用的内容">
            {quotes.map((text) => (
              <li className="composer-quote" key={text}>
                {/* 卡片里只显示前几行，段落之间的空行折掉，不占 3 行的额度；悬停看全文。 */}
                <span className="composer-quote-text" title={text}>{text.replace(/\n{2,}/g, '\n')}</span>
                <button
                  type="button"
                  className="composer-quote-remove"
                  title="不引用这段"
                  aria-label="不引用这段"
                  onClick={() => removeQuote(text)}
                >
                  <Icon name="close" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {images.length > 0 || preparing > 0 || pasteError ? (
          <div className="composer-images">
            {images.map((image) => (
              <figure className="composer-image" key={image.id}>
                <button
                  type="button"
                  className="composer-image-open"
                  title="点开看大图"
                  aria-label="点开看大图"
                  onClick={() => setPreviewId(image.id)}
                >
                  <img src={image.url} alt="待发送的图片" />
                </button>
                <button
                  type="button"
                  className="composer-image-remove"
                  title="移除这张图"
                  aria-label="移除这张图"
                  onClick={() => removeImage(image.id)}
                >
                  <Icon name="close" />
                </button>
              </figure>
            ))}
            {preparing > 0 ? (
              <div className="composer-image is-loading" aria-label="正在处理图片">
                <Icon name="loader" />
              </div>
            ) : null}
            {pasteError ? <p className="composer-image-error">{pasteError}</p> : null}
          </div>
        ) : null}
        {skillMenuOpen ? (
          <div className="skill-menu" id={skillMenuId} role="listbox" aria-label="选择要调用的 skill" ref={skillMenuRef}>
            {matches.map((skill, index) => (
              <div
                key={skill.name}
                id={`${skillMenuId}-${index}`}
                role="option"
                aria-selected={index === active}
                className={`skill-menu-item${index === active ? ' is-active' : ''}`}
                title={skill.description}
                // 按下时不抢走输入框的焦点，否则菜单先收起来，点不上。
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActiveSkill(index)}
                onClick={() => pickSkill(skill.name)}
              >
                <span className="skill-menu-name">/{skill.name}</span>
                <span className="skill-menu-desc">{skill.description}</span>
              </div>
            ))}
            {matches.length === 0 ? (
              <p className="skill-menu-empty">
                {skills === null
                  ? '正在读取 skill…'
                  : skillsError
                    ? `skill 列表读不出来：${skillsError}`
                    : skills.length === 0
                      ? '没有可用的 skill，放在 ~/.agents/skills 里的会出现在这里'
                      : `没有叫「${query}」的 skill，Enter 会当普通消息发出去`}
              </p>
            ) : null}
          </div>
        ) : null}
        {mentionMenuOpen ? (
          <div className="skill-menu mention-menu" id={mentionMenuId} role="listbox" aria-label="选择要派给的 Agent" ref={mentionMenuRef}>
            {mentionMatches.map((agent, index) => (
              <div
                key={agent.id}
                id={`${mentionMenuId}-${index}`}
                role="option"
                aria-selected={index === activeMentionIndex}
                className={`skill-menu-item mention-menu-item${index === activeMentionIndex ? ' is-active' : ''}`}
                title={agent.detail}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActiveMention(index)}
                onClick={() => pickMention(agent.name)}
              >
                {(() => {
                  const logo = agent.logo ?? agentLogos[agent.id as keyof typeof agentLogos];
                  return logo ? <img className="mention-logo" src={logo} alt="" /> : null;
                })()}
                <span className="skill-menu-name">@{agent.name}</span>
                <span className="skill-menu-desc">{agent.detail}</span>
              </div>
            ))}
            {mentionMatches.length === 0 ? (
              <p className="skill-menu-empty">没有叫「{mentionQuery}」的 Agent，Enter 会当普通消息发出去</p>
            ) : null}
          </div>
        ) : null}
        <div className="composer-field">
          {skillMention ? (
            // 一层和输入框字体、字距、换行完全一样的影子文字：只给 `/名字` 画底色，字本身透明。
            // 看起来就是输入框里那块被标了出来，光标、选中、输入都还是原来的 textarea 在管。
            <div
              className="composer-highlight"
              aria-hidden="true"
              // 和 textarea 一样给滚动条让位（没滚动条时就是 0）。
              style={{ paddingRight: `calc(6px + ${scrollbarWidth}px)` }}
            >
              <div className="composer-highlight-inner" ref={skillHighlightRef}>
                {message.slice(0, skillMention.start)}
                <mark>{message.slice(skillMention.start, skillMention.end)}</mark>
                {message.slice(skillMention.end)}
              </div>
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            value={message}
            disabled={!editable}
            rows={1}
            aria-label="发消息给小黑"
            aria-autocomplete={props.loadSkills || props.mentionAgents ? 'list' : undefined}
            aria-controls={skillMenuOpen ? skillMenuId : mentionMenuOpen ? mentionMenuId : undefined}
            aria-activedescendant={
              skillMenuOpen && matches.length > 0
                ? `${skillMenuId}-${active}`
                : mentionMenuOpen && mentionMatches.length > 0
                  ? `${mentionMenuId}-${activeMentionIndex}`
                  : undefined
            }
            placeholder={placeholder}
            onChange={(event) => {
              setMessage(event.target.value);
              setCaret(event.target.selectionStart);
              // 脚本写入（小黑的浏览器工具、自动化测试）时未必有 focus 事件；收到输入就当焦点在这里。
              setFocused(true);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={onKeyDown}
            onPaste={(event) => void onPaste(event)}
            onScroll={syncHighlightScroll}
          />
        </div>
        <div className="composer-bar">
          {props.scopePicker ? (
            <span
              className={`composer-scope-wrap${
                props.scopePicker.selectedId !== null && !locked ? ' is-clearable' : ''
              }`}
            >
              <Picker
                className="scope-chip composer-scope is-picker"
                label="选择项目空间"
                title="在哪个仓库里干活；不选仓库就是自由对话"
                value={props.scopePicker.commanderSelected ? COMMANDER_SCOPE : (props.scopePicker.selectedId ?? FREE_SCOPE)}
                options={[
                  { value: COMMANDER_SCOPE, label: '指挥官', image: commanderLogo, hint: '多 Agent 协作与队伍编排' },
                  { value: FREE_SCOPE, label: '自由对话', icon: 'chat' },
                  ...props.scopePicker.workspaces.map((workspace) => ({
                    value: workspace.id,
                    label: scopeNames.get(workspace.id) ?? workspace.name,
                    icon: 'folder' as const,
                    title: workspace.path,
                  })),
                ]}
                actions={[{ key: 'add', label: '添加仓库…', icon: 'folderPlus', run: () => props.scopePicker?.onAdd() }]}
                disabled={locked}
                onChange={(value) => {
                  if (value === COMMANDER_SCOPE) props.scopePicker?.onSelectCommander?.();
                  else props.scopePicker?.onSelect(value === FREE_SCOPE ? null : value);
                }}
              >
                {props.scopePicker.commanderSelected ? (
                  <img className="composer-scope-icon composer-scope-logo" src={commanderLogo} alt="" />
                ) : (
                  <Icon name={props.hasWorkspace ? 'folder' : 'chat'} className="composer-scope-icon" />
                )}
                <span>{props.scopeLabel}</span>
                <Icon name="chevron" className="picker-chevron" />
              </Picker>
              {props.scopePicker.selectedId !== null && !locked ? (
                <button
                  className="composer-scope-clear"
                  type="button"
                  title="取消选中的仓库，切回自由对话"
                  aria-label="取消选中的仓库，切回自由对话"
                  onClick={() => props.scopePicker?.onSelect(null)}
                >
                  <Icon name="close" />
                </button>
              ) : null}
            </span>
          ) : (
            <span className="scope-chip composer-scope">
              {props.commanderScope ? (
                <img className="composer-scope-icon composer-scope-logo" src={commanderLogo} alt="" />
              ) : (
                <Icon name={props.hasWorkspace ? 'folder' : 'chat'} />
              )}
              {props.scopeLabel}
            </span>
          )}
          {props.hasWorkspace && props.branch ? (
            <span className="composer-branch" data-tip={props.branch}>
              <Icon name="gitBranch" />
              <span>{props.branch}</span>
            </span>
          ) : null}
          {props.onSelectModel && props.models.length > 0 ? (
            <Picker
              className="composer-model is-picker"
              label="选择模型"
              title={props.modelId}
              value={props.modelId}
              options={groupModelRefsByProvider(
                props.models.includes(props.modelId) ? props.models : [props.modelId, ...props.models],
              ).flatMap(({ provider, refs }) =>
                refs.map((ref) => ({
                  value: ref,
                  label: modelOptionLabel(ref, props.costRatios?.[ref]),
                  group: props.providerNames?.[provider] ?? provider,
                  title: ref,
                })),
              )}
              disabled={props.running || locked}
              onChange={(ref) => props.onSelectModel?.(ref)}
            >
              <span>{shortModelName(props.modelId)}</span>
              <Icon name="chevron" className="picker-chevron" />
            </Picker>
          ) : (
            // 选中的模型只显示短名，倍率只留在下拉选项里。
            <span className="composer-model" title={props.modelId}>{shortModelName(props.modelId)}</span>
          )}
          {props.onSelectContextLimit && props.contextLimit !== null ? (
            // 紧跟模型：上限是按模型记的（阶梯线各厂商不一样），所以它就排在模型后面。
            <Picker
              className="composer-model is-picker composer-context"
              label="选择上下文上限"
              title="上下文上限：超了就自动压缩，下一次提问生效"
              value={String(props.contextLimit)}
              options={CONTEXT_LIMIT_OPTIONS.map((option) => ({
                value: String(option.value),
                label: option.label,
                hint: option.hint,
              }))}
              disabled={props.running || locked}
              onChange={(value) => props.onSelectContextLimit?.(Number(value))}
            >
              <span>上下文 {contextLimitLabel(props.contextLimit)}</span>
              <Icon name="chevron" className="picker-chevron" />
            </Picker>
          ) : null}
          {props.onSelectEffort && props.effort ? (
            <Picker
              className="composer-model is-picker composer-effort"
              label="选择思考强度"
              title="思考强度，下一次提问生效"
              value={props.effort}
              options={effortLevelsFor(props.modelId).map((level) => ({ value: level, label: effortLabel(level) }))}
              disabled={props.running || locked}
              onChange={(level) => props.onSelectEffort?.(level)}
            >
              <span>{effortLabel(props.effort)}</span>
              <Icon name="chevron" className="picker-chevron" />
            </Picker>
          ) : null}
          {props.approvalMode && props.onSelectApprovalMode ? (
            // 跑着的时候也能切：从下一步操作开始按新模式。
            <Picker
              className="composer-model is-picker composer-approval"
              label="选择确认模式"
              title="确认模式，切换后从下一步操作生效"
              value={props.approvalMode}
              options={APPROVAL_MODE_OPTIONS}
              onChange={(mode) => props.onSelectApprovalMode?.(mode)}
            >
              <span>{APPROVAL_MODE_LABELS[props.approvalMode]}</span>
              <Icon name="chevron" className="picker-chevron" />
            </Picker>
          ) : null}
          {props.running && !steerOnly && hasDraft ? (
            <button
              className="send-button is-queue"
              type="button"
              aria-label={`做完再发（${platformKeys('⌥ Enter')}）`}
              disabled={!editable || preparing > 0}
              onClick={() => void submit(undefined, 'queue')}
            >
              <Icon name="queue" />
              <span className="button-tip">
                先排队，等这一轮做完再自动发，不打断小黑（{platformKeys('⌥ Enter')}）
              </span>
            </button>
          ) : null}
          {props.running && !steerOnly && hasDraft ? (
            <button
              className="send-button"
              type="submit"
              aria-label="插入当前任务（Enter）"
              disabled={!editable || preparing > 0}
            >
              <Icon name="arrowUp" />
              <span className="button-tip">
                马上并进这一轮，小黑下一个动作就能看到（Enter）
              </span>
            </button>
          ) : null}
          {props.running && !steerOnly ? (
            <button className="send-button is-stop" type="button" title="停止" aria-label="停止" onClick={props.onStop}>
              <Icon name="stop" />
            </button>
          ) : (
            <button
              className="send-button"
              type="submit"
              title="发送"
              aria-label="发送"
              disabled={!editable || !hasDraft || preparing > 0}
            >
              <Icon name="arrowUp" />
            </button>
          )}
        </div>
      </form>
      {/* 图本身被移除（previewImage 变成 null）时浮层自然不渲染。 */}
      {previewImage ? (
        <ImageLightbox
          src={previewImage.url}
          alt={previewImage.name ?? '待发送的图片'}
          onClose={closePreview}
        />
      ) : null}
      <p className="composer-hint">
        {props.running && !steerOnly ? (
          <>
            <kbd>Enter</kbd> 插入 · <kbd>{platformKeys('⌥ Enter')}</kbd> 做完再发 · <kbd>Shift + Enter</kbd> 换行 · 点方块停止
          </>
        ) : (
          <>
            <kbd>Enter</kbd> 发送 · <kbd>Shift + Enter</kbd> 换行
            {props.loadSkills ? (
              <>
                {' '}
                · <kbd>/</kbd> 调用 skill
              </>
            ) : null}
          </>
        )}
      </p>
    </div>
  );
}
