// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { useState, useRef, KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { PageHeader } from '../components/ui.tsx';
import { Textarea } from '@ludy/ui/components/textarea';
import { Button } from '@ludy/ui/components/button';
import { Send, Loader2 } from 'lucide-react';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '@ludy/ui/lib/interaction';
import { VyTasksRail, type TaskItem, type TaskStatus } from '../components/vy/vy-tasks-rail.tsx';
import { VyTaskDetailDialog } from '../components/vy/vy-task-detail-dialog.tsx';

// Mocked initial data for Phase 1 Slice B
const MOCK_TASKS: TaskItem[] = [
  {
    id: 't-1',
    title: 'Duyệt báo giá bán hàng #SO-2026-001',
    status: 'readyForReview',
    timestamp: '10 phút trước',
    sourceRecords: [
      { id: 'r-1', name: 'SO-2026-001.pdf', type: 'Sales Order' },
      { id: 'r-2', name: 'Báo giá chuẩn', type: 'Template' }
    ],
    planSteps: [
      'Kiểm tra thông tin khách hàng và điều khoản thanh toán.',
      'Gửi tài liệu SO-2026-001.pdf qua email.',
      'Cập nhật trạng thái CRM thành "Đã gửi báo giá".'
    ]
  },
  {
    id: 't-2',
    title: 'Xác nhận khoản chi 5,000,000đ từ Bank A',
    status: 'needsInput',
    timestamp: '1 giờ trước',
    sourceRecords: [
      { id: 'r-3', name: 'Giao dịch ngân hàng', type: 'Bank Statement' }
    ],
    planSteps: [
      'Kiểm tra lại chứng từ liên quan khoản chi.',
      'Tạo yêu cầu chi hộ hoặc ghi nhận chi phí.'
    ]
  },
  {
    id: 't-3',
    title: 'Gợi ý phân bổ chi phí tháng 11',
    status: 'suggested',
    timestamp: 'Hôm qua',
    sourceRecords: [
      { id: 'r-4', name: 'Báo cáo chi phí T11', type: 'Report' }
    ],
    planSteps: [
      'Phân tích ngân sách các phòng ban.',
      'Đề xuất tỷ lệ phân bổ tự động.'
    ]
  },
  {
    id: 't-4',
    title: 'Theo dõi tiến độ hợp đồng #CT-102',
    status: 'tracking',
    timestamp: '2 ngày trước',
    sourceRecords: [
      { id: 'r-5', name: 'Hợp đồng CT-102', type: 'Contract' }
    ],
    planSteps: [
      'Gửi thông báo nhắc nhở các bên ký kết.',
      'Ghi nhận khi có đủ chữ ký.'
    ]
  }
];

export function VyWorkspacePage() {
  const t = useTranslations('vyWorkspace');
  const [filter, setFilter] = useState<TaskStatus>('all');
  const [selectedTask, setSelectedTask] = useState<TaskItem | null>(null);
  
  const [draftText, setDraftText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const filteredTasks = filter === 'all' 
    ? MOCK_TASKS 
    : MOCK_TASKS.filter(t => t.status === filter);

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // IME-safe (isComposing check is often handled by React natively, but Shift+Enter vs Enter is standard)
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      handleSend();
    }
  };

  const handleSend = () => {
    if (!draftText.trim()) return;
    setIsSending(true);
    // Mock send
    setTimeout(() => {
      setDraftText('');
      setIsSending(false);
    }, 500);
  };

  const handleApprove = (id: string) => {
    if (typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      (document as any).startViewTransition(() => {
        console.log('Approved task', id);
        flushSync(() => {
          setSelectedTask(null);
        });
      });
    } else {
      console.log('Approved task', id);
      setSelectedTask(null);
    }
  };

    console.log('Approved task', id);
    setSelectedTask(null);
  };

  const handleStart = (id: string) => {
    if (typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      (document as any).startViewTransition(() => {
        console.log('Started task', id);
        flushSync(() => {
          setSelectedTask(null);
        });
      });
    } else {
      console.log('Started task', id);
      setSelectedTask(null);
    }
  };

    console.log('Started task', id);
    setSelectedTask(null);
  };

  return (
    <div className="flex h-full overflow-hidden bg-background">
      {/* Main chat / stream area */}
      <div className="flex-1 flex flex-col min-w-0">
        <PageHeader title={t('title')} />
        
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <div className="text-center text-sm text-muted-foreground mt-10">
            Trợ lý Vy (AI-Native Workspace) đang hoạt động.
          </div>
          {/* Messages will render here chronologically */}
        </div>

        {/* Persistent IME-safe bottom composer */}
        <div className="shrink-0 border-t border-border bg-card p-4">
          <label htmlFor="vy-workspace-composer" className="sr-only">Nhập nội dung gửi Vy...</label>
          <div className="flex items-end gap-2 max-w-4xl mx-auto w-full">
            <Textarea
              id="vy-workspace-composer"
              ref={composerRef}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder="Hỏi Vy hoặc ra lệnh công việc..."
              rows={2}
              disabled={isSending}
              className="min-h-[3rem] resize-none flex-1 [field-sizing:content]"
            />
            <Button
              type="button"
              size="icon"
              disabled={isSending || !draftText.trim()}
              onClick={handleSend}
              className={cn(PHONE_TARGET, "mb-1")}
            >
              {isSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      </div>

      {/* Unified Right-hand Rail */}
      <VyTasksRail
        filter={filter}
        onFilterChange={setFilter}
        tasks={filteredTasks}
        onSelectTask={setSelectedTask}
      />

      <VyTaskDetailDialog
        open={!!selectedTask}
        onOpenChange={(open) => !open && setSelectedTask(null)}
        task={selectedTask}
        onApprove={handleApprove}
        onStart={handleStart}
      />
    </div>
  );
}
