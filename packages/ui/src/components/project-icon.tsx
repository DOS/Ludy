// SPDX-License-Identifier: AGPL-3.0-only
import { cn } from "cn"
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  BotIcon,
  BugIcon,
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  FlagIcon,
  GripVerticalIcon,
  KanbanIcon,
  Link2Icon,
  ListChecksIcon,
  ListIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  TagIcon,
  TargetIcon,
  TrendingUpIcon,
  UnlinkIcon,
  UserIcon,
  UsersIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"

// Consistent 16px, stroke 1.5 icons for Projects screens (DESIGN.md §3.7).
const PROJECT_ICONS = {
  alertTriangle: AlertTriangleIcon,
  archive: ArchiveIcon,
  arrowDown: ArrowDownIcon,
  arrowUp: ArrowUpIcon,
  back: ArrowLeftIcon,
  board: KanbanIcon,
  bot: BotIcon,
  bug: BugIcon,
  calendar: CalendarIcon,
  check: CheckIcon,
  checklist: ListChecksIcon,
  clock: ClockIcon,
  download: DownloadIcon,
  edit: PencilIcon,
  filters: SlidersHorizontalIcon,
  flag: FlagIcon,
  grip: GripVerticalIcon,
  link: Link2Icon,
  list: ListIcon,
  play: PlayIcon,
  plus: PlusIcon,
  remove: XIcon,
  repeat: RepeatIcon,
  sparkles: SparklesIcon,
  square: SquareIcon,
  tag: TagIcon,
  target: TargetIcon,
  template: CopyIcon,
  trendingUp: TrendingUpIcon,
  unlink: UnlinkIcon,
  user: UserIcon,
  users: UsersIcon,
  wrench: WrenchIcon,
} as const

type ProjectIconName = keyof typeof PROJECT_ICONS

function ProjectIcon({ name, className, ...props }: { name: ProjectIconName } & React.ComponentProps<"svg">) {
  const Icon = PROJECT_ICONS[name]
  return <Icon data-slot="project-icon" aria-hidden="true" strokeWidth={1.5} className={cn("size-4 shrink-0", className)} {...props} />
}

export { ProjectIcon, type ProjectIconName }
