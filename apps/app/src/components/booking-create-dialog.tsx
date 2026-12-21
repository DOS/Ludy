// SPDX-License-Identifier: AGPL-3.0-only
// Staff booking creation dialog (#6613): owners/admins pick any active event type, members pick from active types they host,
// pick an existing contact, choose a free slot from the type's public slot availability, and submit crm.booking.create.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { Contact, EventType, FilterAst } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { BookingSettingsLink } from './booking-link.tsx';
import { FormDialog } from './form-dialog.tsx';
import { ErrorText, Field, isEmailAddress } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import type { Slot } from '../lib/booking.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { SlotPicker, whenOf } from '../routes/booking-page.tsx';

const CONTACT_PICK_LIMIT = 8;
const SEARCH_PAUSE_MS = 250;

export function BookingCreateDialog({
  slug,
  zone,
  eventTypes,
  typesLoaded = true,
  manager,
  onClose,
}: {
  slug: string;
  zone: string;
  eventTypes: readonly EventType[];
  typesLoaded?: boolean;
  manager: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('bookings.create');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [typeId, setTypeId] = useState('');
  const [contactSearch, setContactSearch] = useState('');
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [note, setNote] = useState('');
  const contactSearchRef = useRef<HTMLInputElement>(null);

  const chosenType = eventTypes.find((e) => e.id === typeId) ?? eventTypes[0] ?? null;
  const term = useDebounced(contactSearch.trim(), SEARCH_PAUSE_MS);
  const filters: FilterAst | undefined = term ? { v: 1, all: [{ field: 'search', op: 'contains', value: term }] } : undefined;
  const contacts = useQuery({
    ...orpc.crm.contacts.list.queryOptions({ input: { ...(filters ? { filters } : {}), limit: CONTACT_PICK_LIMIT } }),
    enabled: chosenType !== null && selectedContact === null,
  });

  const create = useMutation(
    orpc.crm.bookings.create.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.bookings.key() });
        onClose();
      },
    }),
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!chosenType || !selectedContact || !selectedSlot || create.isPending) return;
    create.mutate({
      eventTypeId: chosenType.id,
      partyId: selectedContact.id,
      startsAt: selectedSlot.start,
      ...(note.trim() ? { note: note.trim() } : {}),
      timeZone: zone,
    });
  };

  const contactItems = contacts.data?.items ?? [];
  const contactHasEmail = selectedContact ? Boolean(selectedContact.email && isEmailAddress(selectedContact.email)) : true;
  const slotPath = chosenType ? `/api/booking/${encodeURIComponent(slug)}/${encodeURIComponent(chosenType.slug)}` : '';

  return (
    <FormDialog
      title={t('title')}
      description={t('description')}
      testId="booking-create-dialog"
      submitTestId="booking-create-submit"
      submitLabel={t('submit')}
      wide
      busy={create.isPending}
      dirty={Boolean(selectedContact || selectedSlot || note.trim())}
      submitDisabled={!chosenType || !selectedContact || !selectedSlot}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      {!typesLoaded ? (
        <p className="text-sm text-muted-foreground" role="status">
          {common('loading')}
        </p>
      ) : chosenType === null ? (
        <div className="space-y-2 text-sm text-muted-foreground" data-testid="booking-create-no-types">
          <p>{manager ? t('noTypes') : t('noTypesMember')}</p>
          {manager && (
            <BookingSettingsLink slug={slug} anchor="eventTypes" className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
              {t('noTypesLink')}
            </BookingSettingsLink>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2" data-testid="booking-create-grid">
            <div className="min-w-0 space-y-3">
              <Field label={t('typeLabel')}>
                {(control) => (
                  <NativeSelect
                    {...control}
                    className="w-full"
                    value={chosenType.id}
                    data-testid="booking-create-type"
                    onChange={(e) => {
                      setTypeId(e.target.value);
                      setSelectedSlot(null);
                      create.reset();
                    }}
                  >
                    {eventTypes.map((e) => (
                      <NativeSelectOption key={e.id} value={e.id}>
                        {e.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>

              {selectedContact ? (
                <div className="space-y-1.5" data-testid="booking-create-contact-selected">
                  <p className="text-sm font-normal text-muted-foreground">{t('contactLabel')}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-2.5 text-sm">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{selectedContact.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{selectedContact.email ?? t('contactNoEmailShort')}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setSelectedContact(null);
                        create.reset();
                        setTimeout(() => contactSearchRef.current?.focus(), 0);
                      }}
                      data-testid="booking-create-contact-change"
                    >
                      {t('contactChange')}
                    </Button>
                  </div>
                  {!contactHasEmail && (
                    <p role="status" className="text-xs text-warning" data-testid="booking-create-no-email-hint">
                      {t('contactNoEmailHint')}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2" data-testid="booking-create-contact-picker">
                  <Field label={t('contactLabel')}>
                    {(control) => (
                      <Input
                        {...control}
                        ref={contactSearchRef}
                        type="search"
                        placeholder={t('contactSearchPlaceholder')}
                        maxLength={100}
                        value={contactSearch}
                        onChange={(e) => setContactSearch(e.target.value)}
                        data-testid="booking-create-contact-search"
                      />
                    )}
                  </Field>
                  <div aria-live="polite">
                    {contacts.error ? (
                      <ErrorText>{errorMessage(contacts.error)}</ErrorText>
                    ) : contacts.isPending ? (
                      <p className="text-xs text-muted-foreground" role="status">
                        {t('contactLoading')}
                      </p>
                    ) : contactItems.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t('contactEmpty')}</p>
                    ) : (
                      <ul className="max-h-44 space-y-1 overflow-y-auto">
                        {contactItems.map((c) => (
                          <li key={c.id}>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={`h-auto min-h-7 w-full justify-between gap-2 py-1.5 text-left ${PHONE_TARGET}`}
                              onClick={() => {
                                setSelectedContact(c);
                                create.reset();
                              }}
                              data-testid="booking-create-contact-item"
                            >
                              <span className="truncate font-medium text-foreground">{c.name}</span>
                              <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">{c.email ?? t('contactNoEmailShort')}</span>
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="min-w-0 space-y-3">
              <div className="space-y-1.5" data-testid="booking-create-slot-section">
                <p className="text-sm font-normal text-muted-foreground">{t('slotLabel')}</p>
                {selectedSlot ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-2.5 text-sm" data-testid="booking-create-slot-selected">
                    <span className="font-medium text-foreground">{whenOf(selectedSlot, zone, locale)}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setSelectedSlot(null);
                        create.reset();
                      }}
                      data-testid="booking-create-slot-change"
                    >
                      {t('slotChange')}
                    </Button>
                  </div>
                ) : (
                  <div className="max-h-64 overflow-y-auto rounded-lg border border-border p-2.5">
                    <SlotPicker
                      key={chosenType.id}
                      path={slotPath}
                      zone={zone}
                      onPick={(s) => {
                        setSelectedSlot(s);
                        create.reset();
                      }}
                    />
                  </div>
                )}
              </div>

              <Field label={t('noteLabel')}>
                {(control) => (
                  <Textarea
                    {...control}
                    rows={2}
                    maxLength={1000}
                    placeholder={t('notePlaceholder')}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    data-testid="booking-create-note"
                  />
                )}
              </Field>
            </div>
          </div>

          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
        </div>
      )}
    </FormDialog>
  );
}
