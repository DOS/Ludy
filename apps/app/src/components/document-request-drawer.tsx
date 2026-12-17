// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankLine } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@ludy/ui/components/sheet';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { useFormat } from '../i18n/provider.tsx';
import { DateInput } from './date-input.tsx';

export function DocumentRequestDrawer({
  bankLines,
  legalEntityId,
  open,
  onOpenChange,
}: {
  bankLines: readonly BankLine[];
  legalEntityId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('bank');
  const tCommon = useTranslations('common');
  const f = useFormat();
  
  const [recipientName, setRecipientName] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [channel, setChannel] = useState<'email' | 'zalo_copy' | 'link'>('zalo_copy');
  const [dueDate, setDueDate] = useState<string | undefined>();
  const [note, setNote] = useState('');
  
  const [copied, setCopied] = useState(false);

  const { mutate: createRequest, isPending } = useMutation({
    mutationFn: async () => {
      return client.financeDocumentRequests.create({
        legalEntityId,
        bankLineIds: bankLines.map((l) => l.id),
        recipientName,
        ...(recipientEmail ? { recipientEmail } : {}),
        channel,
        ...(dueDate ? { dueDate } : {}),
        ...(note ? { note } : {}),
      });
    },
    onSuccess: () => {
      toast(t('document_request_created'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.byBankLines.key() });
      onOpenChange(false);
    },
    onError: (err) => {
      toast(`${t('document_request_failed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const handleCopyZalo = async () => {
    let text = `Yêu cầu bổ sung chứng từ:\n\n`;
    if (note) text += `${note}\n\n`;
    text += `Các giao dịch cần bổ sung:\n`;
    for (const l of bankLines) {
      text += `- ${f.date(l.date)}: ${f.money(l.amount)} - ${l.description}\n`;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={t('cancel')} className="w-full sm:max-w-xl overflow-y-auto" aria-describedby="document-request-drawer-desc">
        <SheetHeader>
          <SheetTitle>{t('document_request_title')}</SheetTitle>
          <SheetDescription id="document-request-drawer-desc">{t('document_request_desc', { count: String(bankLines.length) })}</SheetDescription>
        </SheetHeader>
        
        <div className="mt-6 flex flex-col gap-4">
          <div>
            <Label htmlFor="req-name">{t('recipient_name')}</Label>
            <Input id="req-name" value={recipientName} onChange={e => setRecipientName(e.target.value)} minLength={1} className="min-h-[44px]" />
          </div>
          
          <div>
            <Label htmlFor="req-channel">{t('channel')}</Label>
            <NativeSelect id="req-channel" value={channel} onChange={(e) => setChannel(e.target.value as 'email' | 'zalo_copy' | 'link')} className="min-h-[44px]">
              <NativeSelectOption value="zalo_copy">{t('channel_zalo_copy')}</NativeSelectOption>
              <NativeSelectOption value="email">{t('channel_email')}</NativeSelectOption>
              <NativeSelectOption value="link">{t('channel_link')}</NativeSelectOption>
            </NativeSelect>
          </div>

          {channel === 'email' && (
            <div>
              <Label htmlFor="req-email">{t('recipient_email')}</Label>
              <Input id="req-email" type="email" value={recipientEmail} onChange={e => setRecipientEmail(e.target.value)} className="min-h-[44px]" />
            </div>
          )}

          <div>
            <Label htmlFor="req-due-date">{t('due_date')}</Label>
            <DateInput id="req-due-date" value={dueDate ?? ''} onChange={setDueDate} />
          </div>

          <div>
            <Label htmlFor="req-note">{t('note_optional')}</Label>
            <Textarea id="req-note" value={note} onChange={e => setNote(e.target.value)} rows={3} />
          </div>

          {channel === 'zalo_copy' && bankLines.length > 0 && (
            <div className="rounded-md border p-4 bg-muted/30">
              <div className="flex items-center justify-between mb-2">
                <span className="font-medium text-sm">{t('preview_zalo')}</span>
                <Button variant="outline" size="sm" onClick={handleCopyZalo} className="min-h-[44px]">
                  {copied ? <ProjectIcon name="check" className="w-4 h-4 mr-2" /> : <ProjectIcon name="template" className="w-4 h-4 mr-2" />}
                  {copied ? t('copied') : t('copy')}
                </Button>
              </div>
              <div className="text-sm whitespace-pre-wrap opacity-80">
                {`Yêu cầu bổ sung chứng từ:\n\n${note ? note + '\n\n' : ''}Các giao dịch cần bổ sung:\n${bankLines.slice(0, 3).map(l => `- ${f.date(l.date)}: ${f.money(l.amount)} - ${l.description}`).join('\n')}${bankLines.length > 3 ? `\n... và ${bankLines.length - 3} dòng khác` : ''}`}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 mt-4">
            <Button variant="outline" onClick={() => onOpenChange(false)} className="min-h-[44px]">{t('cancel')}</Button>
            <Button onClick={() => createRequest()} disabled={!recipientName || (channel === 'email' && !recipientEmail) || isPending} className="min-h-[44px]">
              {isPending ? t('sending') : t('send_request')}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
