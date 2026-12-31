'use client';

import { editedCashback, stackedBonus } from '@/lib/storeCard';
import { savePendingCards } from '@/lib/pendingCardSave';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ratesOn, dayKey, type RateEntry } from '@/lib/cardRates';
import { orderPnl } from '@/lib/orderPnl';
import { COSTCO_REWARD_DEFAULT_RATE, COSTCO_REWARD_RATE_KEY, costcoReward, isCostco, parseRewardRate } from '@/lib/costcoReward';
import { parseUserEditedFields } from '@/lib/orderFieldSync';
import type { CardForShare } from '@/lib/giftCardShare';
import { trackingUrl } from '@/lib/trackingUrl';
import { toOrderDateInputValue, fromOrderDateInputValue } from '@/lib/formatOrderDate';
import { isPhotoFile, ocrStillRunning, planDroppedPhotos } from '@/lib/fileDrop';
import { useFileDrop } from '@/lib/useFileDrop';

export type OrderFormHandle = {
  submit(opts?: { lockAfterSave?: boolean }): void;
  isSaving(): boolean;
};

type Buyer = { id: number; name: string };
type MerchantRate = { merchant: string; pointsPerDollar: number };
type Card = { id: number; name: string; retiredAt?: string | null; rewardsRate: number | null; excludeShippingFromCashback: boolean; basePointsPerDollar: number | null; merchantRates: MerchantRate[]; rateHistory?: RateEntry[] };

type OrderFormProps = {
  returnTo?: string;
  // Extra buttons rendered inline with Save Changes / Save and Lock (top row).
  // Currently: Lock Order + View on <merchant> from the parent page. Kept as
  // a slot so the form component doesn't need to know about merchant URLs.
  topExtras?: React.ReactNode;
  /** New order started from an unsorted photo (Sort & Assign → Create order). */
  initialPhotoId?: number;
  initialData?: {
    id: number;
    platform: string;
    orderNumber: string | null;
    groupReferenceId: string | null;
    orderDate: string;
    itemDescription: string | null;
    cost: number;
    shippingCost: number;
    insuranceCost: number;
    returnedCost?: number;
    bgShortPaid?: number | null;
    /** Card Center cards; the P&L preview counts only the sent share. */
    giftCards?: CardForShare[];
    /** Commissions owed on the order (cents each): they come off P&L at once, paid or not. */
    commissions?: { amountCents: number }[];
    salePrice: number | null;
    salePriceSynced: boolean;
    buyerId: number | null;
    paidBy?: string | null;
    bgPaidAmount?: number | null;
    bgClaimPaidAmount?: number | null;
    bgPaidAt?: string | Date | null;
    cardId: number | null;
    cashbackAmount: number;
    portalCashback: number | null;
    amexOfferDollars: number | null;
    amexOfferPoints: number | null;
    /** Costco Executive reward (lib/costcoReward.ts); a typed one is listed in userEditedFields. */
    memberReward?: number | null;
    /** Retailer promo credit (Amazon Gift Card Reward), dollars. Info only, not in profit. */
    retailerReward?: number | null;
    merchandiseSubtotal?: number | null;
    taxAmount?: number | null;
    cancelled?: boolean;
    userEditedFields?: string | null;
    shippingAddress: string | null;
    trackingNumbers: string | null;
    trackingValues: string | null;
    delayedShipping: boolean;
    noRushBonusPercent: number | null;
    notes: string | null;
    overdueAt: string | null;
    deliveryDeadline: string | null;
    lost: boolean;
    locked: boolean;
    updatedAt?: string | Date;
  };
};

const DEFAULT_PLATFORMS = ['Amazon', 'Walmart', 'Costco'];


function parseAmt(v: string): number {
  return parseFloat(v.replace(/,/g, '')) || 0;
}

const OrderForm = forwardRef<OrderFormHandle, OrderFormProps>(function OrderForm({ initialData, returnTo, topExtras, initialPhotoId }, ref) {
  const router = useRouter();
  const [buyers, setBuyers] = useState<Buyer[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [platforms, setPlatforms] = useState<string[]>(DEFAULT_PLATFORMS);
  const [newBuyer, setNewBuyer] = useState('');
  const [newCard, setNewCard] = useState('');
  const [saving, setSaving] = useState(false);
  type PendingCard = { merchant: string; value: string; cardNumber: string; pin: string };
  const [pendingCards, setPendingCards] = useState<PendingCard[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [paymentSaved, setPaymentSaved] = useState(false);
  // Set once POST /api/orders succeeded, so a retry after a partial failure
  // (gift cards that did not save) never creates a second order.
  const createdIdRef = useRef<number | null>(null);
  const [gcForm, setGcForm] = useState<PendingCard>({ merchant: '', value: '', cardNumber: '', pin: '' });
  const [addingGc, setAddingGc] = useState(false);
  // Unsorted photos (Sort & Assign) that can go on a new CardCenter order and fill it in.
  type PoolPhoto = { id: number; originalName: string; rotation: number; photoOcr: { status: string; kind: string | null; strength: string | null } | null };
  const [pool, setPool] = useState<PoolPhoto[] | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const pickedRef = useRef<number[]>([]);
  pickedRef.current = picked;
  const [prefillNote, setPrefillNote] = useState('');
  // Photos dropped (or chosen) on a new order: the photo section shows for any buyer.
  const [forcePool, setForcePool] = useState(false);
  const [dropBusy, setDropBusy] = useState(0);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [isPaid, setIsPaid] = useState(initialData?.salePriceSynced ?? false);
  const [isLost, setIsLost] = useState(initialData?.lost ?? false);
  const [markingPaid, setMarkingPaid] = useState(false);
  const [markingLost, setMarkingLost] = useState(false);
  const [trackingValues, setTrackingValues] = useState<Record<string, string>>(() => {
    try { return JSON.parse(initialData?.trackingValues ?? '{}'); } catch { return {}; }
  });
  const [paidError, setPaidError] = useState('');
  const [customPlatform, setCustomPlatform] = useState(
    initialData ? !DEFAULT_PLATFORMS.includes(initialData.platform) : false
  );
  const [customPlatformInput, setCustomPlatformInput] = useState(
    initialData && !DEFAULT_PLATFORMS.includes(initialData.platform) ? initialData.platform : ''
  );

  const rewardTyped = parseUserEditedFields(initialData?.userEditedFields ?? null).includes('memberReward');
  const [rewardRate, setRewardRate] = useState(COSTCO_REWARD_DEFAULT_RATE);
  const [form, setForm] = useState({
    platform: initialData?.platform ?? 'Amazon',
    orderNumber: initialData?.orderNumber ?? '',
    groupReferenceId: initialData?.groupReferenceId ?? '',
    orderDate: initialData ? toOrderDateInputValue(initialData.orderDate) : toOrderDateInputValue(new Date().toISOString()),
    itemDescription: initialData?.itemDescription ?? '',
    cost: initialData?.cost?.toString() ?? '',
    shippingCost: initialData?.shippingCost?.toString() ?? '0',
    insuranceCost: initialData?.insuranceCost?.toString() ?? '0',
    salePrice: initialData?.salePrice?.toString() ?? '',
    buyerId: initialData?.buyerId?.toString() ?? '',
    paidBy: initialData?.paidBy ?? '',
    paidAmount: initialData?.bgPaidAmount?.toString() ?? '',
    paidOn: initialData?.bgPaidAt ? new Date(initialData.bgPaidAt).toISOString().slice(0, 10) : '',
    cardId: initialData?.cardId?.toString() ?? '',
    cashbackAmount: initialData?.cashbackAmount?.toString() ?? '0',
    portalCashback: initialData?.portalCashback?.toString() ?? '',
    amexOfferDollars: initialData?.amexOfferDollars?.toString() ?? '',
    amexOfferPoints: initialData?.amexOfferPoints?.toString() ?? '',
    retailerReward: initialData?.retailerReward?.toString() ?? '',
    merchandiseSubtotal: initialData?.merchandiseSubtotal?.toString() ?? '',
    // Only a reward the user typed shows here; empty means the computed one.
    memberReward: rewardTyped ? (initialData?.memberReward?.toString() ?? '') : '',
    shippingAddress: initialData?.shippingAddress ?? '',
    trackingNumbers: initialData?.trackingNumbers ?? '',
    notes: initialData?.notes ?? '',
    overdueAt: initialData?.overdueAt ? toOrderDateInputValue(initialData.overdueAt) : '',
    deliveryDeadline: initialData?.deliveryDeadline ? toOrderDateInputValue(initialData.deliveryDeadline).slice(0, 10) : '',
  });
  const [cashbackSaveError, setCashbackSaveError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/buyers').then(r => r.json()).then(setBuyers);
    fetch(`/api/cards${initialData?.cardId ? `?include=${initialData.cardId}` : ''}`).then(r => r.json()).then(setCards);
    fetch('/api/settings').then(r => r.json())
      .then((s: Record<string, string>) => setRewardRate(parseRewardRate(s?.[COSTCO_REWARD_RATE_KEY])))
      .catch(() => {});
    fetch('/api/orders/platforms').then(r => r.json()).then((saved: string[]) => {
      setPlatforms(prev => {
        const all = [...prev];
        for (const p of saved) if (!all.includes(p)) all.push(p);
        return all;
      });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    function onSalePriceUpdated(e: Event) {
      const price = (e as CustomEvent<number>).detail;
      setForm(prev => ({ ...prev, salePrice: String(price) }));
    }
    window.addEventListener('sale-price-updated', onSalePriceUpdated);
    return () => window.removeEventListener('sale-price-updated', onSalePriceUpdated);
  }, []);

  const set = useCallback((field: string, value: string) => {
    setForm(prev => ({ ...prev, [field]: value }));
  }, []);

  // Auto-calculate cashback when card or cost changes, and persist if it
  // differs from the stored value so the orders list page stays in sync.
  // Inputs as the form opened. Opening an old order must not rewrite its stored
  // cashback just because the rate source changed; only an edit here (or a
  // cashback that was never set) recomputes and saves it.
  const openedWith = useRef([form.cardId, form.cost, form.shippingCost, form.insuranceCost, form.orderDate].join('|'));
  useEffect(() => {
    const inputsKey = [form.cardId, form.cost, form.shippingCost, form.insuranceCost, form.orderDate].join('|');
    if (initialData && inputsKey === openedWith.current && (initialData.cashbackAmount ?? 0) !== 0) return;
    if (!form.cardId) { set('cashbackAmount', '0'); return; }
    const card = cards.find(c => c.id === parseInt(form.cardId));
    if (!card) return; // cards not loaded yet, or a card this list does not know: leave the stored cashback alone, never zero it
    // The rate in effect on the order date, so an old order keeps its old earnings after a rate change.
    const rates = card ? ratesOn(card, dayKey(new Date(form.orderDate))) : null;
    if (!card || !rates || rates.rewardsRate == null) { set('cashbackAmount', '0'); return; }
    // The full amount, as the imports save it. What a return takes back comes
    // off in the P&L (keptCashback, lib/orderPnl.ts), so it must not come off here too.
    const cost = parseAmt(form.cost);
    const shipping = parseAmt(form.shippingCost);
    const insurance = parseAmt(form.insuranceCost);
    // A retired store-card sibling's rate already includes the bonus (lib/storeCard.ts); every other card stacks it.
    const cb = editedCashback({ cost, shipping, insurance, rate: rates.rewardsRate, excludeShipping: card.excludeShippingFromCashback, cardId: card.id, delayedShipping: !!initialData?.delayedShipping, noRushBonusPercent: initialData?.noRushBonusPercent });
    const cbStr = cb.toFixed(2);
    set('cashbackAmount', cbStr);
    if (initialData && Math.abs(cb - (initialData.cashbackAmount ?? 0)) > 0.01) {
      setCashbackSaveError(null);
      fetch(`/api/orders/${initialData.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cashbackAmount: cb }),
      }).then(res => {
        if (!res.ok) throw new Error(`save failed: ${res.status}`);
      }).catch(e => {
        console.error('[OrderForm] cashback auto-save failed:', e);
        setCashbackSaveError('Failed to save cashback — will retry on next edit or save.');
      });
    }
  }, [form.cardId, form.cost, form.shippingCost, form.insuranceCost, form.orderDate, cards, set]);

  // The extra percent this order's cashback already includes, so the card list does not read as the lower rate.
  const noRushBonus = (cardId: number) => initialData?.delayedShipping ? stackedBonus(cardId, initialData.noRushBonusPercent) : 0;

  async function addCard() {
    if (!newCard.trim()) return;
    const res = await fetch('/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newCard.trim() }),
    });
    const card = await res.json();
    setCards(prev => [...prev, card].sort((a, b) => a.name.localeCompare(b.name)));
    set('cardId', String(card.id));
    setNewCard('');
  }

  async function addBuyer() {
    if (!newBuyer.trim()) return;
    const res = await fetch('/api/buyers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newBuyer.trim() }),
    });
    const buyer = await res.json();
    setBuyers(prev => [...prev, buyer].sort((a, b) => a.name.localeCompare(b.name)));
    set('buyerId', String(buyer.id));
    setNewBuyer('');
  }

  const selectedBuyerName = buyers.find(b => b.id === parseInt(form.buyerId))?.name ?? '';
  const showPhotoPool = !initialData && (/cardcenter/i.test(selectedBuyerName) || initialPhotoId != null || forcePool);

  useEffect(() => {
    if (!showPhotoPool || pool) return;
    fetch('/api/orders/attachments/unassigned').then(r => r.json())
      .then((d: { attachments?: PoolPhoto[] }) => setPool(d.attachments ?? []))
      .catch(() => setPool([]));
  }, [showPhotoPool, pool]);

  // Fill what the photo shows into fields that are still empty. Gift cards
  // missing a value or brand open in the add form for the user to finish.
  // A just-dropped photo is still being read, so waitForOcr polls until OCR finishes (about a minute at most).
  const fillFromPhoto = useCallback(async (id: number, waitForOcr = false) => {
    type Prefill = { status: string; prefill: {
      platform?: string; orderNumber?: string; orderDate?: string; cost?: string; cardId?: number;
      giftCard?: PendingCard;
    } };
    let data: Prefill;
    for (let tries = 0; ; tries++) {
      const res = await fetch(`/api/orders/attachments/unassigned/${id}/prefill`);
      if (!res.ok) return;
      data = await res.json() as Prefill;
      if (!waitForOcr || !ocrStillRunning(data.status) || tries >= 20) break;
      setPrefillNote('Reading the photo…');
      await new Promise(r => setTimeout(r, 3000));
    }
    // Taken off the order while it was being read: leave the form alone.
    if (!pickedRef.current.includes(id)) return;
    const { status, prefill: pf } = data;
    if (status !== 'done') { setPrefillNote('This photo has not been read yet, so nothing was filled in. Fill it in by hand or try again in a moment.'); return; }
    const filled: string[] = [];
    setForm(prev => {
      const next = { ...prev };
      if (pf.platform && platforms.includes(pf.platform) && !prev.orderNumber && !prev.cost) { next.platform = pf.platform; filled.push('platform'); }
      if (pf.orderNumber && !prev.orderNumber) { next.orderNumber = pf.orderNumber; filled.push('order #'); }
      if (pf.cost && !prev.cost) { next.cost = pf.cost; filled.push('price'); }
      if (pf.cardId && !prev.cardId) { next.cardId = String(pf.cardId); filled.push('card'); }
      if (pf.orderDate) { next.orderDate = `${pf.orderDate}T12:00`; filled.push('date'); }
      return next;
    });
    const gc = pf.giftCard;
    if (gc) {
      if (gc.merchant && gc.value) {
        setPendingCards(p => p.some(c => c.cardNumber === gc.cardNumber) ? p : [...p, gc]);
      } else {
        setGcForm(gc);
        setAddingGc(true);
      }
      filled.push('gift card');
      // A gift card photo on an order with no buyer yet: it's a CardCenter order.
      const cc = buyers.find(b => /cardcenter/i.test(b.name));
      if (cc) setForm(prev => prev.buyerId ? prev : { ...prev, buyerId: String(cc.id) });
    }
    setPrefillNote(filled.length ? `Filled in from the photo: ${[...new Set(filled)].join(', ')}. Check them before saving.` : 'Nothing readable on this photo to fill in.');
  }, [platforms, buyers]);

  const pickPhoto = useCallback(async (id: number) => {
    if (picked.includes(id)) { setPicked(p => p.filter(x => x !== id)); return; }
    pickedRef.current = [...pickedRef.current, id];
    setPicked(p => [...p, id]);
    await fillFromPhoto(id);
  }, [picked, fillFromPhoto]);

  // Dropped or chosen photos: upload them to the unsorted pool, add them to this
  // order (they move onto it on save, like a tapped photo) and fill the form in.
  const addPhotoFiles = useCallback(async (files: File[]) => {
    const photos = files.filter(isPhotoFile);
    const skipped = files.length - photos.length;
    setForcePool(true);
    if (photos.length === 0) { setPrefillNote(planDroppedPhotos({}, skipped).note ?? ''); return; }
    setDropBusy(n => n + photos.length);
    setPrefillNote('');
    try {
      const fd = new FormData();
      for (const f of photos) fd.append('files', f);
      const res = await fetch('/api/orders/attachments/bulk', { method: 'POST', body: fd });
      if (!res.ok) { setPrefillNote(`Upload failed (HTTP ${res.status}). Try again, or use Bulk Upload.`); return; }
      const plan = planDroppedPhotos(await res.json(), skipped);
      const list = await fetch('/api/orders/attachments/unassigned').then(r => r.json()).catch(() => null) as { attachments?: PoolPhoto[] } | null;
      if (list?.attachments) setPool(list.attachments);
      pickedRef.current = [...pickedRef.current, ...plan.addIds.filter(id => !pickedRef.current.includes(id))];
      setPicked(p => [...p, ...plan.addIds.filter(id => !p.includes(id))]);
      for (const id of plan.addIds) await fillFromPhoto(id, true);
      if (plan.note) setPrefillNote(n => (n ? `${n} ` : '') + plan.note);
    } catch (e) {
      setPrefillNote(`Upload failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDropBusy(n => Math.max(0, n - photos.length));
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  }, [fillFromPhoto]);
  const draggingPhotos = useFileDrop(files => { void addPhotoFiles(files); }, !initialData);

  // Started from Sort & Assign: pick that photo once buyers and cards are loaded.
  const [autoPicked, setAutoPicked] = useState(false);
  useEffect(() => {
    if (initialPhotoId == null || autoPicked || buyers.length === 0) return;
    setAutoPicked(true);
    void pickPhoto(initialPhotoId);
  }, [initialPhotoId, autoPicked, buyers.length, pickPhoto]);

  async function handleSubmit(e: React.FormEvent, opts?: { lockAfterSave?: boolean }) {
    e.preventDefault();
    setSaving(true);
    try {
      const method = initialData ? 'PUT' : 'POST';
      const url = initialData ? `/api/orders/${initialData.id}` : '/api/orders';
      // Serialization lives in lib/formatOrderDate so the read and write
      // sides of this input can't drift apart (see fromOrderDateInputValue
      // for why midnight is special-cased).
      const localToIso = fromOrderDateInputValue;
      const payload: Record<string, unknown> = {
        ...form,
        orderDate: localToIso(form.orderDate),
        trackingValues: JSON.stringify(trackingValues),
      };
      // Tell the server whether the title was typed here, so a link's title is
      // neither overwritten by an untouched old copy nor replaced later.
      // Send the ship-by date only when it was changed here, so a date a link filled in after this form opened is not wiped.
      if (initialData && form.deliveryDeadline === (initialData.deliveryDeadline ? toOrderDateInputValue(initialData.deliveryDeadline).slice(0, 10) : '')) delete payload.deliveryDeadline;
      if (initialData) payload.__titleEdited = form.itemDescription !== (initialData.itemDescription ?? '');
      // Optimistic lock — attach the updatedAt the client loaded so the
      // server can 409 if someone else has modified the row since.
      if (initialData?.updatedAt) {
        payload.__ifUnmodifiedSince = typeof initialData.updatedAt === 'string'
          ? initialData.updatedAt
          : new Date(initialData.updatedAt).toISOString();
      }
      let createdId: number | null = initialData ? null : createdIdRef.current;
      if (createdId == null) {
        const res = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res.status === 409) {
          alert('This order was modified by another session. Reload to see the latest and try again.');
          return;
        }
        // Form state (including typed gift-card numbers and PINs) stays as is.
        if (!res.ok) { setSaveError(`Save failed (HTTP ${res.status}). Nothing was cleared, try again.`); return; }
        if (!initialData) {
          createdId = (await res.json()).id as number;
          createdIdRef.current = createdId;
        }
      }
      setSaveError(null);
      if (!initialData && createdId != null) {
        const created = { id: createdId };
        if (pendingCards.length > 0) {
          const { failed } = await savePendingCards(pendingCards, c =>
            fetch(`/api/orders/${created.id}/gift-cards`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ merchant: c.merchant, value: parseFloat(c.value), cardNumber: c.cardNumber, pin: c.pin || null }),
            })
          );
          if (failed.length > 0) {
            setPendingCards(failed);
            setSaveError(`Order saved, but ${failed.length} gift card${failed.length !== 1 ? 's' : ''} did not. They are still listed below, press Save again to retry.`);
            return;
          }
          setPendingCards([]);
        }
        // Attach the picked photos to the new order.
        for (const photoId of picked) {
          await fetch(`/api/orders/attachments/unassigned/${photoId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: created.id }),
          });
        }
        if (opts?.lockAfterSave) {
          await fetch(`/api/orders/${created.id}/lock`, { method: 'POST' });
        }
        router.push(`/orders/${created.id}`);
      } else {
        if (opts?.lockAfterSave) {
          await fetch(`/api/orders/${initialData?.id}/lock`, { method: 'POST' });
        }
        // Stay on the order detail page after Save so the user can keep
        // editing or lock without bouncing back to /orders.
      }
      router.refresh();
    } catch (err) {
      setSaveError(`Save failed: ${String(err)}. Nothing was cleared, try again.`);
    } finally {
      setSaving(false);
    }
  }

  async function markPaid() {
    setMarkingPaid(true);
    setPaidError('');
    try {
      const res = await fetch(`/api/orders/${initialData!.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ salePriceSynced: true }),
      });
      if (!res.ok) {
        const msg = await res.text();
        setPaidError(`Failed: ${msg || res.status}`);
      } else {
        setIsPaid(true);
      }
    } catch (e) {
      setPaidError(String(e));
    } finally {
      setMarkingPaid(false);
    }
  }

  async function markLost() {
    if (!confirm('Mark this order as lost? Sale price will be set to $0.')) return;
    setMarkingLost(true);
    try {
      const res = await fetch(`/api/orders/${initialData!.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lost: true, salePrice: 0 }),
      });
      if (res.ok) setIsLost(true);
    } finally {
      setMarkingLost(false);
    }
  }

  async function handleDelete() {
    if (!confirm('Delete this order?')) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/orders/${initialData!.id}`, { method: 'DELETE' });
      if (res.ok) {
        router.push(returnTo ?? '/orders');
        router.refresh();
      }
    } finally {
      setDeleting(false);
    }
  }

  // returnedCost isn't editable here — it's derived from the order's return
  // records — but it has to come off the cost side or this preview disagrees
  // with the P&L on the orders list for any order with a partial return.
  // Same formula as the orders list, home page and analytics (lib/orderPnl.ts),
  // so a partly sent Card Center order shows only the sent cards' cost here too.
  const returnedCost = initialData?.returnedCost ?? 0;
  // The Costco Executive reward: the typed one, else what the server will compute on save.
  const costco = isCostco(form.platform);
  const autoReward = costcoReward(
    { platform: form.platform, cost: parseAmt(form.cost), returnedCost, cancelled: initialData?.cancelled ?? false }, rewardRate);
  const memberReward = form.memberReward.trim() !== '' ? parseAmt(form.memberReward) : autoReward;
  const { effCost, profit: pl, share, commission } = orderPnl({
    salePrice: parseAmt(form.salePrice), cost: parseAmt(form.cost), shippingCost: parseAmt(form.shippingCost),
    insuranceCost: parseAmt(form.insuranceCost), returnedCost, cashbackAmount: parseAmt(form.cashbackAmount),
    portalCashback: parseAmt(form.portalCashback), amexOfferDollars: parseAmt(form.amexOfferDollars),
    memberReward, giftCards: initialData?.giftCards, bgShortPaid: initialData?.bgShortPaid, commissions: initialData?.commissions,
    bgPaidAmount: initialData?.bgPaidAmount, bgClaimPaidAmount: initialData?.bgClaimPaidAmount, salePriceSynced: initialData?.salePriceSynced,
    card: cards.find(c => c.id === parseInt(form.cardId)), orderDate: form.orderDate ? new Date(form.orderDate) : undefined,
    noRushBonusPercent: initialData?.noRushBonusPercent, delayedShipping: initialData?.delayedShipping,
  });
  const fmt = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);

  // Expose submit + saving state to the parent so the order-detail page can
  // render the Save Changes / Save and Lock buttons in its header row next
  // to Lock Order and View on <merchant>, instead of inside the form.
  // No dependency array: handleSubmit is redefined fresh every render and
  // closes over the current `form`. Memoizing this on [saving] alone (the
  // previous version) meant selecting a field (e.g. a card) re-rendered
  // without changing `saving`, so the exposed submit() kept calling a
  // stale handleSubmit closure from before that selection — Save would
  // silently send the pre-selection form state. Confirmed live 2026-07-30:
  // picking a card then immediately clicking Save sent cardId: "".
  useImperativeHandle(ref, () => ({
    submit(opts) {
      handleSubmit(
        { preventDefault: () => {} } as React.FormEvent,
        opts,
      );
    },
    isSaving() { return saving; },
  }));

  return (
    <form onSubmit={handleSubmit} className="space-y-6 max-w-2xl">
      {saveError && <p className="text-sm text-red-400 bg-red-950/30 border border-red-900/50 rounded px-3 py-2">{saveError}</p>}
      {draggingPhotos && (
        <div className="fixed inset-0 z-50 pointer-events-none flex items-center justify-center bg-gray-950/70 border-4 border-dashed border-blue-500">
          <p className="text-lg font-medium text-white">Drop photos to add them to this order</p>
        </div>
      )}
      {/* Top-of-form button row removed 2026-07-02 — the parent page
          renders Save Changes / Save and Lock / Lock Order / View next
          to the "Edit Order" heading via the OrderFormHandle ref. */}
      {initialData && topExtras && (
        <div className="flex justify-end gap-2 flex-wrap">
          {topExtras}
        </div>
      )}
      {/* Platform + Order # */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Platform</label>
          {customPlatform ? (
            <div className="flex gap-2 items-center">
              <input
                type="text"
                value={customPlatformInput}
                onChange={e => { setCustomPlatformInput(e.target.value); set('platform', e.target.value); }}
                className="input flex-1"
                placeholder="Merchant name"
                autoFocus
              />
              <button
                type="button"
                onClick={() => { setCustomPlatform(false); set('platform', platforms.includes(customPlatformInput) ? customPlatformInput : platforms[0]); setCustomPlatformInput(''); }}
                className="text-xs text-gray-500 hover:text-white whitespace-nowrap"
              >
                Use preset
              </button>
            </div>
          ) : (
            <div className="flex gap-2 items-center">
              <select value={form.platform} onChange={e => set('platform', e.target.value)} className="input flex-1">
                {platforms.map(p => <option key={p}>{p}</option>)}
              </select>
              <button
                type="button"
                onClick={() => { setCustomPlatform(true); setCustomPlatformInput(''); set('platform', ''); }}
                className="text-xs text-gray-500 hover:text-white whitespace-nowrap"
              >
                Add new
              </button>
            </div>
          )}
        </div>
        <div>
          <label className="label">Order # <span className="text-gray-500">(optional)</span></label>
          <input type="text" value={form.orderNumber} onChange={e => set('orderNumber', e.target.value)} className="input" placeholder="123-4567890-1234567" />
        </div>
        <div>
          <label className="label">Group Reference Number <span className="text-gray-500">(optional override)</span></label>
          <input type="text" value={form.groupReferenceId} onChange={e => set('groupReferenceId', e.target.value)} className="input" placeholder="e.g. 265959442" />
        </div>
      </div>

      {/* Date + Description */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Order Date</label>
          <input type="datetime-local" value={form.orderDate} onChange={e => set('orderDate', e.target.value)} className="input" required />
        </div>
        <div>
          <label className="label">Item Description <span className="text-gray-500">(optional)</span></label>
          <input type="text" value={form.itemDescription} onChange={e => set('itemDescription', e.target.value)} className="input" placeholder="What did you buy?" />
        </div>
      </div>

      {/* Cost + Shipping + Insurance */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="label">Purchase Price</label>
          <input type="text" inputMode="decimal" value={form.cost} onChange={e => set('cost', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" required />
          {returnedCost > 0 && (
            <div className="text-xs text-gray-500 mt-1">
              Effective: <span className="text-gray-300">{fmt(parseAmt(form.cost) - returnedCost)}</span> ({fmt(returnedCost)} returned)
            </div>
          )}
        </div>
        <div>
          <label className="label">Shipping Fee</label>
          <input type="text" inputMode="decimal" value={form.shippingCost} onChange={e => set('shippingCost', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
        </div>
        <div>
          <label className="label">Insurance</label>
          <input type="text" inputMode="decimal" value={form.insuranceCost} onChange={e => set('insuranceCost', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
        </div>
      </div>

      {/* Sale Price + Buyer */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Sale Price</label>
          <input type="text" inputMode="decimal" value={form.salePrice} onChange={e => set('salePrice', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
        </div>
        <div>
          <label className="label">Buyer</label>
          <div className="flex gap-2">
            <select value={form.buyerId} onChange={e => set('buyerId', e.target.value)} className="input flex-1">
              <option value="">— select —</option>
              {buyers.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div className="flex gap-2 mt-1.5">
            <input
              type="text"
              value={newBuyer}
              onChange={e => setNewBuyer(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), addBuyer())}
              className="input flex-1 text-xs py-1"
              placeholder="New buyer name…"
            />
            <button type="button" onClick={addBuyer} className="text-xs bg-gray-700 hover:bg-gray-600 px-2 rounded transition-colors">Add</button>
          </div>
        </div>
        {initialData && (
          <div>
            <label className="label">Paid by (person)</label>
            <input type="text" value={form.paidBy} onChange={e => set('paidBy', e.target.value)} className="input" placeholder="Someone who pays you by Zelle instead of the buyer" />
            {initialData && initialData.paidBy && form.paidBy && (
              <div className="flex gap-2 mt-1.5 items-end">
                <div className="flex-1"><label className="label">Payment received</label>
                  <input type="number" step="0.01" value={form.paidAmount} onChange={e => { set('paidAmount', e.target.value); setPaymentSaved(false); }} className="input" /></div>
                <div className="flex-1"><label className="label">Received on</label>
                  <input type="date" value={form.paidOn} onChange={e => { set('paidOn', e.target.value); setPaymentSaved(false); }} className="input" /></div>
                <button type="button" className="text-xs bg-gray-700 hover:bg-gray-600 px-2 py-2 rounded transition-colors" onClick={async () => {
                  const res = await fetch(`/api/orders/${initialData.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                    bgPaidAmount: form.paidAmount === '' ? null : form.paidAmount,
                    bgPaidAt: form.paidOn ? `${form.paidOn}T12:00:00Z` : null,
                  }) });
                  setSaveError(res.ok ? null : ((await res.json().catch(() => ({}))).error ?? 'Could not save the payment'));
                  setPaymentSaved(res.ok);
                }}>Save payment</button>
                {paymentSaved && <span className="text-xs text-green-400 self-center" role="status">Saved</span>}
              </div>
            )}
          </div>
        )}
      </div>

      {!initialData && (
        <input ref={photoInputRef} type="file" multiple accept="image/*" className="hidden"
          onChange={e => { if (e.target.files?.length) void addPhotoFiles(Array.from(e.target.files)); }} />
      )}
      {!initialData && !showPhotoPool && (
        <button type="button" onClick={() => photoInputRef.current?.click()}
          className="w-full border border-dashed border-gray-700 hover:border-gray-500 rounded-lg px-4 py-3 text-xs text-gray-500 hover:text-gray-300 text-left transition-colors">
          Add photos: drop them anywhere on this page, or click to choose files. Receipts and gift cards fill in the form.
        </button>
      )}
      {showPhotoPool && (
        <div className="border border-gray-700 rounded-lg p-4 space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium text-gray-300">Photos waiting to be sorted</h3>
            <div className="flex items-baseline gap-3">
              <button type="button" onClick={() => photoInputRef.current?.click()} className="text-xs text-gray-500 hover:text-white">+ Add photos</button>
              <a href="/orders/sort-assign" className="text-xs text-gray-500 hover:text-white">Sort &amp; Assign</a>
            </div>
          </div>
          {dropBusy > 0 && <p className="text-xs text-blue-300">Uploading {dropBusy} photo{dropBusy === 1 ? '' : 's'}…</p>}
          {pool == null ? (
            <p className="text-xs text-gray-500">Loading…</p>
          ) : pool.length === 0 ? (
            <p className="text-xs text-gray-500">No unsorted photos. Drop photos anywhere on this page, or upload from the iPhone Shortcut or Bulk Upload, and they show up here.</p>
          ) : (
            <>
              <p className="text-xs text-gray-500">Tap a photo to add it to this order, or drop new photos anywhere on this page. Its card number, PIN, value, price and date fill in where the form is still empty.</p>
              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                {pool.map(p => {
                  const on = picked.includes(p.id);
                  return (
                    <button key={p.id} type="button" onClick={() => pickPhoto(p.id)} title={p.originalName}
                      className={`relative rounded overflow-hidden border-2 ${on ? 'border-blue-500' : 'border-transparent hover:border-gray-600'}`}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/api/orders/attachments/unassigned/${p.id}?thumb=1&r=${p.rotation}`} alt={p.originalName} loading="lazy" className="aspect-square w-full object-cover" />
                      {on && <span className="absolute top-1 right-1 bg-blue-600 text-white text-[10px] px-1 rounded">Added</span>}
                      {p.photoOcr?.kind === 'gift_card' && !on && <span className="absolute bottom-1 left-1 bg-gray-900/80 text-gray-200 text-[10px] px-1 rounded">Card</span>}
                    </button>
                  );
                })}
              </div>
            </>
          )}
          {prefillNote && <p className="text-xs text-amber-300">{prefillNote}</p>}
          {picked.length > 0 && <p className="text-xs text-gray-600">{picked.length} photo{picked.length === 1 ? '' : 's'} will move onto this order when you save it.</p>}
        </div>
      )}

      {/* Gift Cards — shown inline when CardCenter buyer is selected (new orders) */}
      {(() => {
        const selectedBuyer = buyers.find(b => b.id === parseInt(form.buyerId));
        if (!selectedBuyer || !/cardcenter/i.test(selectedBuyer.name)) return null;
        // On edit page, GiftCards component handles this — only show here for new orders
        if (initialData) return null;
        return (
          <div className="border border-gray-700 rounded-lg p-4 space-y-3">
            <h3 className="text-sm font-medium text-gray-300">Gift Cards</h3>
            {pendingCards.length > 0 && (
              <div className="rounded border border-gray-800 overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-gray-900 text-gray-500 uppercase">
                    <tr>
                      <th className="px-3 py-1.5 text-left">Merchant</th>
                      <th className="px-3 py-1.5 text-right">Value</th>
                      <th className="px-3 py-1.5 text-left">Card Number</th>
                      <th className="px-3 py-1.5 text-left">PIN</th>
                      <th className="px-3 py-1.5 w-6"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800">
                    {pendingCards.map((c, i) => (
                      <tr key={i}>
                        <td className="px-3 py-1.5 text-gray-300">{c.merchant}</td>
                        <td className="px-3 py-1.5 text-right text-green-400">${parseFloat(c.value).toFixed(2)}</td>
                        <td className="px-3 py-1.5 font-mono text-gray-300">{c.cardNumber}</td>
                        <td className="px-3 py-1.5 font-mono text-gray-400">{c.pin || '—'}</td>
                        <td className="px-3 py-1.5 text-right">
                          <button type="button" onClick={() => setPendingCards(prev => prev.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400 transition-colors">×</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {addingGc ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <input placeholder="Merchant" value={gcForm.merchant} onChange={e => setGcForm(f => ({ ...f, merchant: e.target.value }))} className="input text-xs py-1" />
                  <input placeholder="Value" type="number" step="0.01" value={gcForm.value} onChange={e => setGcForm(f => ({ ...f, value: e.target.value }))} className="input text-xs py-1" />
                  <textarea
                    // See GiftCards.tsx comment: <textarea rows={1}> is the
                    // only reliable defeat for Firefox's card-autofill
                    // digit-replacement bug.
                    placeholder="Card Number"
                    value={gcForm.cardNumber}
                    onChange={e => setGcForm(f => ({ ...f, cardNumber: e.target.value.replace(/\r?\n/g, '') }))}
                    onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
                    rows={1}
                    autoComplete="off"
                    name="giftCardCode"
                    spellCheck={false}
                    className="input text-xs py-1 font-mono resize-none leading-tight"
                  />
                  <input
                    placeholder="PIN (optional)"
                    value={gcForm.pin}
                    onChange={e => setGcForm(f => ({ ...f, pin: e.target.value }))}
                    // type=password + the readOnly-defocus trick reliably
                    // stops Firefox's card-autofill from intercepting each
                    // keystroke (the plain autoComplete=new-password fix
                    // wasn't enough for the PIN adjacent to a card number).
                    type="password"
                    autoComplete="new-password"
                    name="giftCardPin"
                    inputMode="text"
                    spellCheck={false}
                    readOnly
                    onFocus={e => e.currentTarget.removeAttribute('readonly')}
                    data-lpignore="true"
                    data-1p-ignore="true"
                    className="input text-xs py-1 font-mono"
                  />
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => { if (gcForm.merchant && gcForm.value && gcForm.cardNumber) { setPendingCards(p => [...p, gcForm]); setGcForm({ merchant: '', value: '', cardNumber: '', pin: '' }); setAddingGc(false); } }} className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded transition-colors">Add</button>
                  <button type="button" onClick={() => { setAddingGc(false); setGcForm({ merchant: '', value: '', cardNumber: '', pin: '' }); }} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-3 py-1.5 rounded transition-colors">Cancel</button>
                </div>
              </div>
            ) : (
              <button type="button" onClick={() => setAddingGc(true)} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-3 py-1.5 rounded-md transition-colors">+ Add Gift Card</button>
            )}
            {pendingCards.length > 0 && <p className="text-xs text-gray-600">Gift cards will be saved when you save the order.</p>}
          </div>
        );
      })()}

      {/* Card + Cashback */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Credit Card</label>
          <select value={form.cardId} onChange={e => set('cardId', e.target.value)} className="input">
            <option value="">— no card —</option>
            {cards.map(c => (
              <option key={c.id} value={c.id}>
                {c.name}{c.retiredAt ? ' (retired)' : ''}{c.rewardsRate != null ? ` (${c.rewardsRate}%${String(c.id) === form.cardId && noRushBonus(c.id) > 0 ? ` + ${noRushBonus(c.id)}% delivery bonus` : ''})` : c.basePointsPerDollar != null ? ` (${c.basePointsPerDollar}×)` : ''}
              </option>
            ))}
          </select>
          {(() => {
            if (!form.cardId) return null;
            const card = cards.find(c => c.id === parseInt(form.cardId));
            const baseRate = card ? ratesOn(card, dayKey(new Date(form.orderDate))).basePointsPerDollar : null;
            if (!card || (card.merchantRates.length === 0 && baseRate == null)) return null;
            const platform = customPlatform ? customPlatformInput : form.platform;
            const merchantRate = card.merchantRates.find(r => r.merchant.toLowerCase() === platform.toLowerCase());
            const ppd = merchantRate?.pointsPerDollar ?? baseRate;
            if (!ppd) return null;
            const cost = parseAmt(form.cost);
            const miles = Math.floor(cost * ppd);
            const label = merchantRate ? `${ppd}× (${merchantRate.merchant})` : `${ppd}× (base rate)`;
            return <p className="text-xs text-blue-400 mt-1">~{miles.toLocaleString()} pts at {label}</p>;
          })()}
          <div className="flex gap-2 mt-1.5">
            <input
              type="text"
              value={newCard}
              onChange={e => setNewCard(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), addCard())}
              className="input flex-1 text-xs py-1"
              placeholder="New card name…"
            />
            <button type="button" onClick={addCard} className="text-xs bg-gray-700 hover:bg-gray-600 px-2 rounded transition-colors">Add</button>
          </div>
        </div>
        <div>
          <label className="label">Cashback Amount</label>
          <input type="text" inputMode="decimal" value={form.cashbackAmount} onChange={e => set('cashbackAmount', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
          <p className="text-xs text-gray-500 mt-1">Auto-filled from card rate, edit if needed</p>
          {cashbackSaveError && <p className="text-xs text-red-400 mt-1">{cashbackSaveError}</p>}
        </div>
        <div>
          <label className="label">Portal Cashback</label>
          <input type="text" inputMode="decimal" value={form.portalCashback} onChange={e => set('portalCashback', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
          <p className="text-xs text-gray-500 mt-1">Pending cashback from a portal (TopCashback, Rakuten, etc.)</p>
        </div>
        <div>
          <label className="label">Amex Offer Price Reduction</label>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <input type="text" inputMode="decimal" value={form.amexOfferDollars} onChange={e => set('amexOfferDollars', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
              <p className="text-xs text-gray-500 mt-1">Amex offer credit in dollars</p>
            </div>
            <div>
              <input type="text" inputMode="numeric" value={form.amexOfferPoints} onChange={e => set('amexOfferPoints', e.target.value.replace(/[^0-9]/g, ''))} className="input" placeholder="0" />
              <p className="text-xs text-gray-500 mt-1">Amex offer credit in points</p>
            </div>
          </div>
        </div>
        <div>
          <label className="label">Retailer Reward</label>
          <input type="text" inputMode="decimal" value={form.retailerReward} onChange={e => set('retailerReward', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder="0.00" />
          <p className="text-xs text-gray-500 mt-1">Promo credit from the store (Amazon Gift Card Reward), in dollars. Reference only: counted when spent on a later order</p>
        </div>
        {(costco || form.memberReward !== '' || (initialData?.memberReward ?? 0) > 0) && (
          <div>
            <label className="label">Costco Executive Reward</label>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <input type="text" inputMode="decimal" value={form.memberReward} onChange={e => set('memberReward', e.target.value.replace(/[^0-9.,]/g, ''))} className="input" placeholder={autoReward != null ? autoReward.toFixed(2) : '0.00'} />
                <p className="text-xs text-gray-500 mt-1">
                  {autoReward != null ? `${rewardRate}% of the purchase price` : 'No reward'}; counted like points, not in profit. Type an amount to fix it, empty it to go back
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Shipping Address + Notes */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Shipping Address <span className="text-gray-500">(optional)</span></label>
          <textarea value={form.shippingAddress} onChange={e => set('shippingAddress', e.target.value)} className="input resize-none h-20 text-sm" placeholder="Ship-to address…" />
          <div className="mt-2 space-y-1">
            <label className="text-xs text-gray-500">Tracking Numbers <span className="text-gray-600">(comma-separated)</span></label>
            <input
              type="text"
              value={form.trackingNumbers}
              onChange={e => set('trackingNumbers', e.target.value)}
              onBlur={e => window.dispatchEvent(new CustomEvent('tracking-numbers-updated', { detail: e.target.value }))}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault(); // don't submit the form
                  window.dispatchEvent(new CustomEvent('tracking-numbers-updated', { detail: e.currentTarget.value }));
                }
              }}
              className="input text-xs font-mono"
              placeholder="e.g. 1Z999AA10123456784, TBA123456789000"
            />
            {form.trackingNumbers && (() => {
              const trackingList = form.trackingNumbers.split(',').map(t => t.trim()).filter(Boolean);
              const isSplit = trackingList.length > 1;
              return (
                <div className="space-y-1 pt-0.5">
                  {trackingList.map(t => (
                    <div key={t} className="flex items-center gap-2">
                      <a href={trackingUrl(t)} target="_blank" rel="noopener noreferrer"
                        className="text-xs font-mono bg-gray-800 text-blue-400 hover:text-blue-300 px-2 py-1 rounded hover:bg-gray-700 transition-colors flex-1 truncate">
                        {t}
                      </a>
                      {isSplit && (
                        <input
                          // type=text + inputMode=decimal avoids the
                          // number-input scroll-into-view + arrow-key
                          // page-jump reported on this field. Same UX
                          // (numeric keyboard on mobile, no spinner on
                          // desktop) without the bugs.
                          type="text"
                          inputMode="decimal"
                          pattern="[0-9]*\.?[0-9]*"
                          placeholder="Value"
                          value={trackingValues[t] ?? ''}
                          onChange={e => setTrackingValues(prev => ({ ...prev, [t]: e.target.value }))}
                          onWheel={e => (e.currentTarget as HTMLInputElement).blur()}
                          className="w-24 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-white focus:outline-none focus:border-blue-500"
                        />
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        </div>
        <div>
          <label className="label">Notes <span className="text-gray-500">(optional)</span></label>
          <textarea value={form.notes} onChange={e => set('notes', e.target.value)} className="input resize-none h-20" placeholder="Any additional notes…" />
        </div>
      </div>

      {/* Payment Due Date + Delivery Deadline */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="label">Payment Due Date <span className="text-gray-500">(optional)</span></label>
          <input
            type="date"
            value={form.overdueAt}
            onChange={e => set('overdueAt', e.target.value)}
            className="input"
          />
          <p className="text-xs text-gray-500 mt-1">Set to mark when payment is expected</p>
        </div>
        <div>
          <label className="label">Delivery Deadline <span className="text-gray-500">(optional)</span></label>
          <input
            type="date"
            value={form.deliveryDeadline}
            onChange={e => set('deliveryDeadline', e.target.value)}
            className="input"
          />
          <p className="text-xs text-gray-500 mt-1">Group's hard deadline; badge on order card when set (red within 3 days)</p>
        </div>
      </div>

      {/* P&L Preview */}
      <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 flex gap-6 text-sm">
        <div>
          <span className="text-gray-400">Eff. Cost</span>
          <span className="ml-2 font-medium">{fmt(effCost)}</span>
          {share < 1 && <span className="ml-2 text-xs text-gray-500">{Math.round(share * 100)}% of cards sent; the rest is inventory</span>}
          {commission > 0 && <span className="ml-2 text-xs text-gray-500">includes {fmt(commission)} commission owed</span>}
        </div>
        <div>
          <span className="text-gray-400">Sale</span>
          <span className="ml-2 font-medium">{fmt(parseAmt(form.salePrice))}</span>
        </div>
        <div>
          <span className="text-gray-400">P&L</span>
          <span className={`ml-2 font-bold ${pl >= 0 ? 'text-green-400' : 'text-red-400'}`}>{fmt(pl)}</span>
        </div>
      </div>

      <div className="flex gap-2 flex-wrap">
        {!initialData && (
          <>
            <button type="submit" disabled={saving} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-3 py-1.5 rounded-md transition-colors border border-blue-700 whitespace-nowrap">
              {saving ? 'Saving…' : 'Add Order'}
            </button>
            <button type="button" onClick={() => router.back()} className="bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors border border-gray-700 whitespace-nowrap">
              Cancel
            </button>
          </>
        )}
        {initialData && !isPaid && (
          <button type="button" onClick={markPaid} disabled={markingPaid} className="bg-green-800 hover:bg-green-700 disabled:opacity-50 text-green-200 text-sm px-3 py-1.5 rounded-md transition-colors border border-green-900 whitespace-nowrap">
            {markingPaid ? 'Marking…' : 'Mark as Paid'}
          </button>
        )}
        {initialData && isPaid && (
          <span className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-md bg-green-900/40 text-green-400">
            ✓ Paid
          </span>
        )}
        {paidError && (
          <span className="text-red-400 text-xs self-center">{paidError}</span>
        )}
        {initialData && !isLost && !isPaid && (
          <button type="button" onClick={markLost} disabled={markingLost} className="bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-gray-400 text-sm px-3 py-1.5 rounded-md transition-colors border border-gray-700 whitespace-nowrap">
            {markingLost ? 'Marking…' : 'Mark as Lost'}
          </button>
        )}
        {initialData && isLost && (
          <span className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-md bg-gray-800 text-gray-400">
            Lost
          </span>
        )}
        {initialData && (
          <button type="button" onClick={handleDelete} disabled={deleting} className="bg-red-900/50 hover:bg-red-900 text-red-400 text-sm px-3 py-1.5 rounded-md transition-colors border border-red-900 whitespace-nowrap">
            {deleting ? 'Deleting…' : 'Delete Order'}
          </button>
        )}
      </div>
    </form>
  );
});
export default OrderForm;
