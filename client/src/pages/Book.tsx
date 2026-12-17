import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { BookOpen, CheckCircle2, ChevronLeft, ChevronRight, Clock, Download, Loader2, Lock, Pencil, RefreshCw, ShieldCheck, Sparkles, Truck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import BookReader from "@/components/BookReader";
import BookViewerDialog, { type ViewerStory } from "@/components/BookViewerDialog";
import FixAcrossPages from "@/components/FixAcrossPages";
import PreviewWatermark from "@/components/PreviewWatermark";
import PrintOrderDialog from "@/components/PrintOrderDialog";
import { api, normalizePages, type PreviewState, type StoryListItem, type StoryPage } from "@/lib/api";
import { activeOffer, withOffer, orderIdFor, buyDigital, buyPrint, confirmPendingPurchase, downloadPdf, hasPaid, isPurchased, loadStoryList, pdfCreditFor, readPendingPurchase } from "@/lib/checkout";
import { picturesDone, type ImagesStatus } from "@/lib/createBook";
import { digitalPrice, formatPrice, printPrice, printTierForStory } from "@/lib/pricing";
import { likelyInUS } from "@/lib/region";
import { cn } from "@/lib/utils";
import { activeCutoff, formatCutoff, holidayPhase } from "@/lib/holiday";
import { useNow } from "@/lib/useNow";
import { track } from "@/lib/track";
import { flushReading, onRedrawLimitRaised, openSource, recordReading } from "@/lib/reading";
import { useAuth } from "@/lib/auth";
import { showReviewOptIn } from "@/lib/googleReviews";
import config from "@config";
import { activeSale } from "@/lib/sale";

const IMAGES_POLL_MS = 5000;

/** e.g. "Thu, Nov 5, 10:00 AM" in the visitor's own time zone. */
function offerEnds(ms: number) {
  return new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function hoursLeft(ms: number, now: number) {
  const mins = Math.max(0, Math.round((ms - now) / 60_000));
  return mins >= 60 ? `About ${Math.round(mins / 60)} hour${Math.round(mins / 60) === 1 ? "" : "s"} left.` : `${mins} minute${mins === 1 ? "" : "s"} left.`;
}

/** "2 days" / "5 hours" until the free preview ends. */
function timeLeft(ms: number, now: number) {
  const hours = Math.max(0, (ms - now) / 3_600_000);
  if (hours >= 36) return `${Math.round(hours / 24)} days`;
  if (hours >= 1) return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"}`;
  return "less than an hour";
}

function pageLabel(page: StoryPage, index: number, total: number) {
  if (page.type === "COVER_FRONT" || index === 0) return "Cover";
  if (page.type === "COVER_BACK" || index === total - 1) return "Back cover";
  return `Page ${index}`;
}

/** One quick question on a return visit to a book that hasn't been bought. */
const SURVEY = [
  { key: "price", label: "The price" },
  { key: "likeness", label: "The pictures don't look right" },
  { key: "content", label: "Something in the story is off" },
  { key: "later", label: "I'll buy it later" },
  { key: "trying", label: "Just trying it out" },
] as const;
const visitsKey = (storyId: string) => `sb_visits_${storyId}`;
const surveyKey = (storyId: string) => `sb_survey_${storyId}`;
function storage<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export default function Book() {
  const { storyId } = useParams<{ storyId: string }>();
  const { toast } = useToast();
  const [pages, setPages] = useState<StoryPage[]>([]);
  const [listItem, setListItem] = useState<StoryListItem | undefined>();
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawing, setDrawing] = useState<{ done: number; total: number } | null>(null);
  const watching = useRef(false);
  const [index, setIndex] = useState(0);
  const [readerOpen, setReaderOpen] = useState(false);
  const [busy, setBusy] = useState<null | "pdf" | "print" | "download" | "confirming">(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [editor, setEditor] = useState(false);
  const [editorMode, setEditorMode] = useState<"view" | "edit" | "redraw">("view");
  /** Open the editor on a page, straight into redrawing its picture or editing its words. */
  const openEditor = (mode: "view" | "edit" | "redraw", at = index) => {
    recordReading(storyId, { name: "fix_open", cta: mode, page: at, view: readerOpen ? "reader" : "inline" });
    setReaderOpen(false);
    setIndex(Math.min(at, Math.max(0, total - 1)));
    setEditorMode(mode);
    setEditor(true);
  };
  const [fixTip, setFixTip] = useState(false);
  const [fixAcross, setFixAcross] = useState<{ issue: string; from: number } | null>(null);
  const [survey, setSurvey] = useState<"ask" | "done" | null>(null);
  const purchaseRef = useRef<HTMLDivElement>(null);
  const pollTimer = useRef<number | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);

  const title = pages.find((p) => p.title)?.title || listItem?.title || "Your book";
  const author = pages.find((p) => p.author)?.author;
  const purchased = isPurchased(listItem) || !!preview?.purchased;
  const printed = hasPaid(listItem, "pdf_and_book");
  // The PDF price is credited toward the printed book (the backend applies it at checkout).
  const pdfCredit = pdfCreditFor(listItem);
  // The follow-up email's discount, while it's open. Re-checked each minute so it disappears on time.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const offer = activeOffer(listItem, clock);
  const showOffer = offer && !purchased;
  // Black Friday – Cyber Monday sale on printed books (lib/sale.ts). For print, the sale or the email offer,
  // whichever is bigger, as the backend charges (services/sale.js). The PDF only ever gets the email offer.
  const sale = activeSale(clock);
  const printDeal = sale && !(showOffer && offer && offer.pct > sale.pct)
    ? { pct: sale.pct, label: `${sale.name} ${sale.pct}% off` }
    : showOffer && offer ? { pct: offer.pct, label: `${offer.pct}% off (your offer)` } : null;
  const locked = !!preview?.locked && !purchased;

  const loadBook = useCallback(async () => {
    const [detail, list] = await Promise.all([api<{ pages?: StoryPage[]; preview?: PreviewState }>(`/stories/${storyId}`), loadStoryList()]);
    setPages(normalizePages(detail.pages, storyId!));
    setPreview(detail.preview ?? null);
    setListItem(list.find((s) => s.storyId === storyId));
  }, [storyId]);

  // Merge picture progress by page number (the status response has no page ids).
  const applyImagesStatus = useCallback((s: ImagesStatus) => {
    setPages((prev) =>
      prev.map((page) => {
        const u = s.pages?.find((l) => Number(l.pageNumber) === Number(page.pageNumber));
        if (!u || page.locked) return page;
        return { ...page, status: u.status, imageUrl: u.imageUrl ?? page.imageUrl };
      }),
    );
    // Right after "generate-images" the backend may not have marked pages pending yet,
    // so keep showing progress while we're watching until every picture is finished.
    const inProgress = !picturesDone(s) && (watching.current || (s.counts?.pending ?? 0) > 0);
    setDrawing(inProgress ? { done: s.counts?.completed ?? 0, total: s.counts?.total ?? 0 } : null);
  }, []);

  const watchPictures = useCallback(() => {
    if (pollTimer.current) window.clearInterval(pollTimer.current);
    watching.current = true;
    const startedAt = Date.now();
    const stop = () => {
      watching.current = false;
      if (pollTimer.current) window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    };
    const tick = async () => {
      try {
        const s = await api<ImagesStatus>(`/stories/${storyId}/images-status`);
        if (picturesDone(s)) track("book_ready", { story_id: storyId, seconds: Math.round((Date.now() - startedAt) / 1000) });
        if (picturesDone(s) || Date.now() - startedAt > 20 * 60_000) stop();
        applyImagesStatus(s);
      } catch {
        // Keep polling through transient errors.
      }
    };
    void tick();
    pollTimer.current = window.setInterval(tick, IMAGES_POLL_MS);
  }, [storyId, applyImagesStatus]);

  useEffect(() => {
    if (!storyId) return;
    loadBook()
      .then(async () => {
        track("view_book", { story_id: storyId });
        const s = await api<ImagesStatus>(`/stories/${storyId}/images-status`).catch(() => null);
        // ?new=1: just created in the wizard, drawing has started even if no page is marked yet.
        const justCreated = new URLSearchParams(window.location.search).get("new") === "1";
        if (s && ((s.counts?.pending ?? 0) > 0 || (justCreated && !picturesDone(s)))) watchPictures();
        else if (s) applyImagesStatus(s);
      })
      .catch((err) => setLoadError(err.message || "We couldn't load this book."))
      .finally(() => setLoading(false));
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
      void flushReading(true);
    };
  }, [storyId, loadBook, watchPictures, applyImagesStatus]);

  // Reading the book to the end or starting to buy earns more redraws; the backend says when.
  useEffect(() => {
    onRedrawLimitRaised((id, limit) => {
      if (id === storyId) setListItem((item) => (item ? { ...item, regenerationLimit: Math.max(limit, item.regenerationLimit ?? 0) } : item));
    });
    return () => onRedrawLimitRaised(null);
  }, [storyId]);

  // Coming back from Stripe: wait for the payment to be confirmed.
  const { user } = useAuth();
  const buyerEmail = useRef(user?.email);
  buyerEmail.current = user?.email;
  useEffect(() => {
    const pending = readPendingPurchase();
    const returned = new URLSearchParams(window.location.search).get("purchased") === "1";
    if (!pending || pending.storyId !== storyId) return;
    if (!returned) return;
    setBusy("confirming");
    confirmPendingPurchase((list) => setListItem(list.find((s) => s.storyId === storyId)))
      .then(async (ok) => {
        if (!ok) return;
        toast({ title: "Thank you! Your book is unlocked.", description: pending.downloadOption === "pdf_and_book" ? "Your printed book is on its way." : "Download it below any time." });
        showReviewOptIn(pending, orderIdFor(pending), buyerEmail.current);
        // Locked pages open up now that it's bought.
        await loadBook().catch(() => undefined);
      })
      .finally(() => {
        setBusy(null);
        const url = new URL(window.location.href);
        url.searchParams.delete("purchased");
        window.history.replaceState({}, "", url.toString());
      });
  }, [storyId, toast, loadBook]);

  const total = pages.length;
  const page = pages[Math.min(index, Math.max(0, total - 1))];
  // Before purchase pages carry a small "Preview" band (the cover stays clean).
  const watermarked = !purchased && index > 0;
  const noPictures = !loading && !drawing && pages.length > 0 && pages.every((p) => !p.imageUrl && !p.locked);
  // Pages with no picture yet (locked preview pages aside). A book can't be bought until every page has one;
  // checkout refuses it too (services/storyAccess.js missingPictureCount).
  const missingPictures = loading || drawing ? 0 : pages.filter((p) => !p.imageUrl && !p.locked).length;
  const cantBuy = !!drawing || missingPictures > 0;
  const printTier = printTierForStory(total);

  /* ------------------------------ tracking ------------------------------ */
  const opened = useRef(false);
  useEffect(() => {
    if (loading || !total || opened.current) return;
    opened.current = true;
    const source = openSource();
    recordReading(storyId, { name: "book_open", of: total, source });
    if (source === "created" && !purchased) setFixTip(true);
    // A return visit to a book that isn't bought: ask one quick question (once).
    const visits = storage(() => Number(localStorage.getItem(visitsKey(storyId!)) || 0) + 1, 1);
    storage(() => localStorage.setItem(visitsKey(storyId!), String(visits)), undefined);
    const asked = storage(() => localStorage.getItem(surveyKey(storyId!)), "x");
    if (!purchased && visits >= 2 && !asked && source !== "created") setSurvey("ask");
  }, [loading, total, storyId, purchased]);

  const pageSince = useRef<{ page: number; at: number } | null>(null);
  const finished = useRef(false);
  useEffect(() => {
    if (loading || !total) return;
    const now = Date.now();
    const prev = pageSince.current;
    pageSince.current = { page: index, at: now };
    if (index >= total) return; // the reader's end screen
    recordReading(storyId, { name: "page_view", page: index, of: total, ms: prev ? now - prev.at : undefined, view: readerOpen ? "reader" : "inline" });
    if (pages[index]?.locked) recordReading(storyId, { name: "locked_view", page: index });
    if (index === total - 1 && !finished.current) {
      finished.current = true;
      recordReading(storyId, { name: "read_complete", of: total, view: readerOpen ? "reader" : "inline" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, loading, total]);

  useEffect(() => {
    if (index === total && readerOpen && !purchased) recordReading(storyId, { name: "buy_view", view: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, readerOpen]);

  // The buy section scrolled into view (once per visit).
  useEffect(() => {
    const el = purchaseRef.current;
    if (!el || purchased || typeof IntersectionObserver === "undefined") return;
    let seen = false;
    const io = new IntersectionObserver((entries) => {
      if (!seen && entries.some((e) => e.isIntersecting)) {
        seen = true;
        recordReading(storyId, { name: "buy_view", view: "inline" });
        io.disconnect();
      }
    }, { threshold: 0.3 });
    io.observe(el);
    return () => io.disconnect();
  }, [storyId, purchased, loading]);

  const cta = (name: string) => recordReading(storyId, { name: "cta_click", cta: name, view: readerOpen ? "reader" : "inline" });

  /* ------------------------------ actions ------------------------------ */
  // Printed books ship to the US only: elsewhere the PDF is the main offer.
  const [inUS, setInUS] = useState(true);
  // Christmas shipping (lib/holiday.ts): expressOnly = only Expedited arrives in time; instantGift = too late to ship.
  const shipPhase = holidayPhase(useNow());
  const shipCutoff = activeCutoff(shipPhase);
  const pdfFirst = !inUS || shipPhase === "instantGift";
  useEffect(() => setInUS(likelyInUS()), []);
  const viewerStory = useMemo<ViewerStory | null>(
    () => (storyId ? { storyId, title, pages, purchased, regenerationUsed: listItem?.regenerationUsed, regenerationLimit: listItem?.regenerationLimit } : null),
    [storyId, title, pages, listItem, purchased],
  );

  const openPrintOrder = (from: string) => {
    if (cantBuy) return;
    cta(from);
    track("open_print_order", { story_id: storyId, in_us: inUS });
    setReaderOpen(false);
    setPrintOpen(true);
  };
  const scrollToPurchase = () => purchaseRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });

  const startDigital = async (from: string) => {
    if (cantBuy) return;
    cta(from);
    recordReading(storyId, { name: "checkout_start", cta: "pdf" });
    await flushReading(true);
    setBusy("pdf");
    try {
      await buyDigital(storyId!);
    } catch (err) {
      recordReading(storyId, { name: "checkout_error", cta: "pdf" });
      toast({ title: "Checkout failed", description: (err as Error).message, variant: "destructive" });
      setBusy(null);
    }
  };

  const download = async () => {
    setBusy("download");
    try {
      await downloadPdf(storyId!, title);
      toast({ title: "Download started" });
    } catch (err) {
      toast({ title: "Download failed", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const drawPictures = async () => {
    try {
      await api(`/stories/${storyId}/generate-images`, { method: "POST", body: {} });
      setDrawing({ done: 0, total: pages.length });
      watchPictures();
    } catch (err) {
      toast({ title: "Couldn't start the pictures", description: (err as Error).message, variant: "destructive" });
    }
  };

  // A book whose pictures never got drawn (e.g. an outage) starts drawing as soon as its owner opens it, once per visit.
  const autoDrew = useRef(false);
  useEffect(() => {
    if (!noPictures || autoDrew.current) return;
    autoDrew.current = true;
    recordReading(storyId, { name: "auto_draw" });
    void drawPictures();
    // Only when the book first shows up blank.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noPictures]);

  // A book with some pictures missing: pages whose drawing failed are drawn again when the owner opens it, once per
  // visit, free of redraws. Only pages the server marks FAILED, and only when nothing is being drawn: a book still
  // being drawn also has missing pictures, and must not be drawn twice.
  const autoFilled = useRef(false);
  useEffect(() => {
    if (loading || noPictures || !missingPictures || purchased || autoFilled.current) return;
    autoFilled.current = true;
    void (async () => {
      try {
        const s = await api<ImagesStatus>(`/stories/${storyId}/images-status`);
        const failed = (s.pages ?? []).filter((p) => p.status === "FAILED" && !p.imageUrl).map((p) => Number(p.pageNumber));
        if (!failed.length || (s.pages ?? []).some((p) => p.status === "PENDING")) return;
        recordReading(storyId, { name: "auto_draw" });
        for (const n of failed) await api(`/stories/${storyId}/pages/${n}/generate-image`, { method: "POST" });
        setDrawing({ done: pages.length - failed.length, total: pages.length });
        watchPictures();
      } catch {
        // The note about missing pages stays, with its own way to fix them.
      }
    })();
    // Only when the gap first shows up.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, noPictures, missingPictures, purchased]);

  const answerSurvey = (answer: string | null) => {
    recordReading(storyId, answer ? { name: "survey_answer", answer } : { name: "survey_dismiss" });
    storage(() => localStorage.setItem(surveyKey(storyId!), answer ?? "dismissed"), undefined);
    setSurvey(answer ? "done" : null);
  };

  const go = (i: number) => setIndex(Math.max(0, Math.min(total - 1, i)));

  if (loading) {
    return <div className="py-24 text-center text-muted-foreground"><Loader2 className="h-6 w-6 animate-spin mx-auto mb-2" aria-hidden />Opening your book…</div>;
  }
  if (loadError || !page) {
    return (
      <div className="container mx-auto px-4 py-16 text-center">
        <p className="mb-4">{loadError ?? "We couldn't find this book."}</p>
        <Button asChild><Link href="/mystories">Go to My Stories</Link></Button>
      </div>
    );
  }

  const text = page.text || page.content || "";
  const printNow = formatPrice(withOffer(printPrice(printTier), printDeal?.pct));
  const pdfNow = formatPrice(withOffer(digitalPrice(), showOffer ? offer.pct : 0));

  // The short "keep this book" panel: end of the reader, and on locked pages.
  const buyPanel = (heading: string) => (
    <div className="space-y-3">
      <p className="text-xl font-display font-bold" dir="auto">{heading}</p>
      {sale ? (
        <p className="text-sm font-bold flex items-center gap-1.5"><span className="rounded bg-neutral-950 text-amber-300 px-1.5 py-0.5 text-xs uppercase tracking-wide">{sale.name}</span>{sale.pct}% off the printed book, applied at checkout</p>
      ) : showOffer && (
        <p className="text-sm font-semibold text-primary flex items-center gap-1.5"><Sparkles className="h-4 w-4" aria-hidden />{offer.pct}% off until {offerEnds(offer.expiresAt)}</p>
      )}
      {inUS && (
        <Button size="lg" className="w-full justify-between" onClick={() => openPrintOrder(readerOpen ? "end_print" : "locked_print")} disabled={!!busy || cantBuy}>
          <span className="flex items-center gap-2"><BookOpen className="h-4 w-4" aria-hidden />Printed book, free shipping</span><span>{printNow}</span>
        </Button>
      )}
      <Button size="lg" variant={inUS ? "outline" : "default"} className="w-full justify-between" onClick={() => startDigital(readerOpen ? "end_pdf" : "locked_pdf")} disabled={!!busy || cantBuy}>
        <span className="flex items-center gap-2"><Download className="h-4 w-4" aria-hidden />{busy === "pdf" ? "Opening checkout…" : "PDF to keep, instantly"}</span><span>{pdfNow}</span>
      </Button>
      <p className="text-xs text-muted-foreground flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden />Apple Pay, Google Pay or card. Read it any time, no watermark.</p>
    </div>
  );

  const cardClass = (primary: boolean) => cn("rounded-xl border-2 p-4 flex flex-col", primary && "border-primary bg-primary/5");
  const printCard = (
    <div className={cardClass(!pdfFirst)}>
      <p className="font-semibold flex items-center gap-2 flex-wrap"><BookOpen className="h-4 w-4 text-primary" aria-hidden />Printed book
        {sale && <span className="rounded-full bg-red-600 text-white px-2 py-0.5 text-xs font-bold">{sale.name} {sale.pct}% off</span>}
      </p>
      <p className="text-3xl font-bold text-primary my-1">
        {printNow}
        {printDeal && <s className="ml-2 text-base font-normal text-muted-foreground">{formatPrice(printPrice(printTier))}</s>}
      </p>
      <ul className="text-sm text-muted-foreground mb-4 flex-1 space-y-1">
        <li className="flex gap-1.5"><CheckCircle2 className="h-4 w-4 text-primary shrink-0" aria-hidden />{printTier}-page full-color book, printed and shipped to your door</li>
        <li className="flex gap-1.5"><CheckCircle2 className="h-4 w-4 text-primary shrink-0" aria-hidden />Includes the digital PDF</li>
        <li className="flex gap-1.5"><Truck className="h-4 w-4 text-primary shrink-0" aria-hidden />{inUS ? "Free standard shipping" : "Free shipping to US addresses only"}</li>
        {inUS && shipPhase === "expressOnly" && shipCutoff && (
          <li className="flex gap-1.5 font-medium text-amber-700"><Truck className="h-4 w-4 shrink-0" aria-hidden />Want it by Christmas? Choose Expedited at checkout by {formatCutoff(shipCutoff)}. Standard will likely arrive after Christmas.</li>
        )}
        {inUS && shipPhase === "instantGift" && (
          <li className="flex gap-1.5 font-medium text-amber-700"><Truck className="h-4 w-4 shrink-0" aria-hidden />Printed books ordered now will likely arrive after Christmas.</li>
        )}
      </ul>
      <Button size={pdfFirst ? "default" : "lg"} variant={pdfFirst ? "outline" : "default"} onClick={() => openPrintOrder("card_print")} disabled={!!busy || cantBuy} className="w-full">Order the printed book</Button>
    </div>
  );
  const pdfCard = (
    <div className={cardClass(pdfFirst)}>
      <p className="font-semibold flex items-center gap-2"><Download className="h-4 w-4 text-primary" aria-hidden />{inUS && shipPhase === "instantGift" ? "Instant Christmas gift" : inUS ? "Digital book only" : "Digital book"}</p>
      <p className="text-3xl font-bold text-primary my-1">
        {pdfNow}
        {showOffer && <s className="ml-2 text-base font-normal text-muted-foreground">{formatPrice(digitalPrice())}</s>}
      </p>
      <p className="text-sm text-muted-foreground mb-4 flex-1">
        {inUS && shipPhase === "instantGift"
          ? `Ready the moment you buy: a full-color PDF to share on Christmas morning, read on any tablet or print at home. Want the printed book too? Order it later and we'll credit the ${formatPrice(digitalPrice())}.`
          : inUS
          ? `Instant PDF without the watermark, yours to read any time. Order the printed book later and we'll credit the ${formatPrice(digitalPrice())}.`
          : "Instant full-color PDF without the watermark. Read it on any phone, tablet or computer, or print it at home or at a local print shop."}
      </p>
      <Button size={pdfFirst ? "lg" : "default"} variant={pdfFirst ? "default" : "outline"} onClick={() => startDigital("card_pdf")} disabled={!!busy || cantBuy} className="w-full">{busy === "pdf" ? "Opening checkout…" : "Get the PDF"}</Button>
    </div>
  );

  return (
    <div className="container mx-auto px-4 sm:px-6 py-5 sm:py-10 max-w-5xl pb-28 md:pb-10">
      <div className="text-center mb-4 sm:mb-6">
        <h1 dir="auto" className="text-2xl sm:text-4xl font-display font-bold">{title}</h1>
        {author && <p className="text-muted-foreground text-sm sm:text-base">by {author}</p>}
      </div>

      {drawing && (
        <Card className="p-4 mb-6 max-w-xl mx-auto" aria-live="polite">
          <p className="font-semibold flex items-center gap-2 mb-2"><Sparkles className="h-4 w-4 text-primary" aria-hidden />Drawing the pictures… {drawing.total ? `${drawing.done} of ${drawing.total}` : ""}</p>
          <Progress value={drawing.total ? (drawing.done / drawing.total) * 100 : 5} />
          <p className="text-xs text-muted-foreground mt-2">This takes about a minute or two. Pages appear as they're finished.</p>
        </Card>
      )}
      {noPictures && (
        <Card className="p-4 mb-6 max-w-xl mx-auto text-center">
          <p className="mb-3">Your story is written. Let's add the pictures.</p>
          <Button onClick={drawPictures} className="gap-2"><Sparkles className="h-4 w-4" aria-hidden />Draw the pictures</Button>
          <p className="text-xs text-muted-foreground mt-3">You can order the book once every page has its picture.</p>
        </Card>
      )}
      {!noPictures && missingPictures > 0 && !purchased && (
        <Card className="p-4 mb-6 max-w-xl mx-auto text-center border-amber-300 bg-amber-50 dark:bg-amber-950/30">
          <p className="font-semibold">{missingPictures} page{missingPictures === 1 ? " is" : "s are"} missing a picture</p>
          <p className="text-sm text-muted-foreground mt-1">Open {missingPictures === 1 ? "that page" : "those pages"} and tap <strong>Redraw this picture</strong>. You can order the book once every page has its picture. Stuck? Email support@storybloom.ai.</p>
        </Card>
      )}

      {fixTip && !drawing && (
        <div className="mb-4 max-w-xl mx-auto rounded-xl bg-primary text-primary-foreground p-3 flex items-start gap-3" role="status">
          <Sparkles className="h-5 w-5 shrink-0 mt-0.5" aria-hidden />
          <p className="text-sm flex-1"><strong>Your book is ready!</strong> If any picture isn't quite right, tap <strong>Redraw this picture</strong> under it and tell us what to change.</p>
          <button type="button" onClick={() => setFixTip(false)} aria-label="Got it" className="p-0.5 opacity-80 hover:opacity-100"><X className="h-4 w-4" /></button>
        </div>
      )}

      {!purchased && !drawing && preview?.endsAt && (
        locked ? (
          <Card className="p-4 mb-5 max-w-xl mx-auto border-primary/40 bg-primary/5">
            <p className="font-semibold flex items-center gap-2"><Lock className="h-4 w-4 text-primary" aria-hidden />Your free preview has ended</p>
            <p className="text-sm text-muted-foreground mt-1">The cover and first pages stay open. Get the book to read every page again, any time.</p>
            <Button size="sm" className="mt-3" onClick={() => { cta("locked_banner"); scrollToPurchase(); }}>See options</Button>
          </Card>
        ) : (
          <p className="mb-4 text-sm text-center text-muted-foreground flex items-center justify-center gap-1.5">
            <Clock className="h-4 w-4 text-primary shrink-0" aria-hidden />
            Free to read for {timeLeft(preview.endsAt, clock)} more. After that, get the book to keep reading.
          </p>
        )
      )}

      <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr] gap-4 md:gap-6 items-start">
        <div
          className="relative mx-auto w-full max-w-[min(100%,calc(62dvh*0.75))] md:max-w-none rounded-2xl overflow-hidden border bg-muted aspect-[3/4]"
          data-clarity-mask="true"
          onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
          onTouchEnd={(e) => {
            const start = touch.current;
            touch.current = null;
            if (!start) return;
            const dx = e.changedTouches[0].clientX - start.x;
            const dy = e.changedTouches[0].clientY - start.y;
            if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(index + (dx < 0 ? 1 : -1));
          }}
        >
          {page.locked ? (
            <button type="button" onClick={() => { cta("locked_page"); scrollToPurchase(); }} className="w-full h-full flex flex-col items-center justify-center gap-2 text-muted-foreground bg-gradient-to-b from-primary/10 to-muted">
              <Lock className="h-8 w-8 text-primary" aria-hidden />
              <span className="font-medium text-foreground px-16 text-center">{pageLabel(page, index, total)} opens when you get the book</span>
            </button>
          ) : page.imageUrl ? (
            <button type="button" className="block w-full h-full" onClick={() => { setReaderOpen(true); recordReading(storyId, { name: "reader_open", page: index }); }} aria-label="Read full screen">
              <img
                src={page.imageUrl}
                alt={`${title}: ${pageLabel(page, index, total).toLowerCase()}`}
                className="w-full h-full object-cover"
                draggable={false}
                onContextMenu={(e) => watermarked && e.preventDefault()}
              />
            </button>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-muted-foreground"><Loader2 className="h-8 w-8 animate-spin" aria-label="Drawing this page" /></div>
          )}
          {watermarked && page.imageUrl && <PreviewWatermark />}
          {index > 0 && (
            <button type="button" onClick={() => go(index - 1)} aria-label="Previous page" className="absolute left-2 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full bg-black/35 text-white flex items-center justify-center backdrop-blur-sm"><ChevronLeft className="h-6 w-6" /></button>
          )}
          {index < total - 1 && (
            <button type="button" onClick={() => go(index + 1)} aria-label="Next page" className="absolute right-2 top-1/2 -translate-y-1/2 h-10 w-10 rounded-full bg-black/35 text-white flex items-center justify-center backdrop-blur-sm"><ChevronRight className="h-6 w-6" /></button>
          )}
          {index > 0 && <span className="absolute top-2 left-2 rounded-full bg-black/40 text-white text-xs px-2 py-0.5">{pageLabel(page, index, total)} · {index + 1}/{total}</span>}
        </div>

        <div className="flex flex-col gap-3 md:gap-4">
          {!page.locked && (
            <Button size="lg" className="w-full gap-2 md:order-last" variant={index === 0 ? "default" : "outline"} onClick={() => { setReaderOpen(true); recordReading(storyId, { name: "reader_open", page: index }); }}>
              <BookOpen className="h-5 w-5" aria-hidden />{index === 0 ? "Read the book" : "Read full screen"}
            </Button>
          )}
          {index === 0 ? (
            <p className="hidden md:block text-2xl font-display font-bold" dir="auto">{title}</p>
          ) : page.locked ? null : (
            <p dir="auto" className={cn("text-lg font-story leading-relaxed whitespace-pre-line md:min-h-[6rem]", !text && "text-center")} data-clarity-mask="true">
              {text || (index === total - 1 ? "The End" : "")}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => go(index - 1)} disabled={index === 0} aria-label="Previous page"><ChevronLeft className="h-4 w-4" /></Button>
            <Button variant="outline" onClick={() => go(index + 1)} disabled={index === total - 1} aria-label="Next page"><ChevronRight className="h-4 w-4" /></Button>
          </div>
          {!drawing && !locked && !page.locked && (
            <div className="rounded-xl border-2 border-dashed border-primary/40 bg-primary/5 p-3">
              <p className="font-semibold text-sm flex items-center gap-1.5"><Sparkles className="h-4 w-4 text-primary" aria-hidden />Not quite right? Fix it in seconds.</p>
              <p className="text-xs text-muted-foreground mt-0.5 mb-2.5">Redraw any picture (hair color, a missing person, a different pose) or change the words. Free, before you buy.</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" className="gap-1.5" onClick={() => openEditor("redraw")}><RefreshCw className="h-3.5 w-3.5" aria-hidden />Redraw this picture</Button>
                {index !== total - 1 && <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openEditor("edit")}><Pencil className="h-3.5 w-3.5" aria-hidden />{index === 0 ? "Edit the title" : "Edit the words"}</Button>}
              </div>
              <button type="button" className="mt-2 text-xs font-medium text-primary underline" onClick={() => { recordReading(storyId, { name: "fix_open", cta: "several", page: index }); setFixAcross({ issue: "", from: index }); }}>
                Same problem on several pages? Fix them together
              </button>
            </div>
          )}
          <div className="flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Pages" data-clarity-mask="true">
            {pages.map((p, i) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={i === index}
                aria-label={pageLabel(p, i, total)}
                onClick={() => setIndex(i)}
                className={cn("relative shrink-0 w-12 h-16 rounded-md overflow-hidden border-2 bg-muted", i === index ? "border-primary" : "border-transparent")}
              >
                {p.imageUrl && <img src={p.imageUrl} alt="" className="w-full h-full object-cover" loading="lazy" draggable={false} />}
                {p.locked && <Lock className="absolute inset-0 m-auto h-4 w-4 text-muted-foreground" aria-hidden />}
              </button>
            ))}
          </div>
        </div>
      </div>

      {survey === "ask" && (
        <Card className="mt-6 p-4 max-w-xl mx-auto relative">
          <button type="button" onClick={() => answerSurvey(null)} aria-label="No thanks" className="absolute right-2 top-2 p-1 text-muted-foreground"><X className="h-4 w-4" /></button>
          <p className="font-semibold pr-6">Quick question: what's stopping you from getting this book?</p>
          <div className="flex flex-wrap gap-2 mt-3">
            {SURVEY.map((s) => (
              <Button key={s.key} size="sm" variant="outline" onClick={() => answerSurvey(s.key)}>{s.label}</Button>
            ))}
          </div>
        </Card>
      )}
      {survey === "done" && (
        <p className="mt-6 text-sm text-center text-muted-foreground">Thank you! If a picture or the words need work, tap “Redraw this picture” or “Edit the words”, or email support@storybloom.ai and we'll help.</p>
      )}

      <div ref={purchaseRef} className="mt-8 scroll-mt-24">
        {busy === "confirming" ? (
          <Card className="p-6 text-center"><Loader2 className="h-5 w-5 animate-spin mx-auto mb-2" aria-hidden />Confirming your payment…</Card>
        ) : purchased ? (
          <Card className="p-6">
            <h2 className="text-2xl font-display font-bold mb-1 flex items-center gap-2"><CheckCircle2 className="h-6 w-6 text-primary" aria-hidden />It's yours</h2>
            <p className="text-muted-foreground mb-4">
              {printed
                ? "Your printed book is being made. You can also download the PDF any time."
                : `Download the PDF to read on any device or print at home. Want a printed keepsake too? We'll take the ${formatPrice(pdfCredit)} you paid for the PDF off the printed book.`}
              {listItem?.expectedDeliveryDate && ` Estimated delivery by ${new Date(listItem.expectedDeliveryDate).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={download} disabled={busy === "download"} className="gap-2">
                {busy === "download" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Download className="h-4 w-4" aria-hidden />}Download PDF
              </Button>
              {!printed && (
                <Button variant="outline" onClick={() => openPrintOrder("owned_print")} className="gap-2">
                  <Truck className="h-4 w-4" aria-hidden />Order a printed copy: {formatPrice(withOffer(printPrice(printTier) - pdfCredit, sale?.pct))}
                </Button>
              )}
              <Button asChild variant="ghost"><Link href="/create">Make another book</Link></Button>
            </div>
          </Card>
        ) : (
          <Card className="p-5 sm:p-6">
            <h2 className="text-2xl font-display font-bold mb-1" dir="auto">Keep {title}</h2>
            <p className="text-muted-foreground mb-5">A keepsake they'll read again and again.</p>
            {sale ? (
              <div className="mb-5 rounded-lg bg-neutral-950 text-white p-3 text-sm">
                <p className="font-bold flex items-center gap-2 flex-wrap"><span className="rounded bg-amber-400 text-neutral-950 px-1.5 py-0.5 text-xs font-extrabold uppercase tracking-wide">{sale.name}</span>{sale.pct}% off the printed book</p>
                <p className="text-white/75 mt-0.5">Already applied at checkout, no code needed. Ends {new Date(sale.endsAt).toLocaleDateString(undefined, { weekday: "long" })} at midnight.{showOffer && offer ? ` Your ${offer.pct}% offer still applies to the PDF.` : ""}</p>
              </div>
            ) : showOffer && (
              <div className="mb-5 rounded-lg border border-primary/40 bg-primary/5 p-3 text-sm">
                <p className="font-semibold text-primary flex items-center gap-1.5"><Sparkles className="h-4 w-4" aria-hidden />{offer.pct}% off this book until {offerEnds(offer.expiresAt)}</p>
                <p className="text-muted-foreground">Already applied at checkout, no code needed. {hoursLeft(offer.expiresAt, clock)}</p>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-[3fr_2fr] gap-4">
              {pdfFirst ? <>{pdfCard}{printCard}</> : <>{printCard}{pdfCard}</>}
            </div>
            {drawing && <p className="text-sm text-muted-foreground mt-3">You can buy as soon as all the pictures are drawn.</p>}
            <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground">
              <li className="flex items-center gap-1.5"><ShieldCheck className="h-4 w-4 text-primary" aria-hidden />Apple Pay, Google Pay or card</li>
              <li className="flex items-center gap-1.5"><Pencil className="h-4 w-4 text-primary" aria-hidden />Edit any page before you buy</li>
              <li className="flex items-center gap-1.5"><Truck className="h-4 w-4 text-primary" aria-hidden />Printed books ship to US addresses</li>
            </ul>
          </Card>
        )}
      </div>

      {!purchased && busy !== "confirming" && !readerOpen && (
        <div className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t bg-background/95 backdrop-blur px-3 py-2.5 flex items-center gap-3 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <div className="flex-1 min-w-0 text-sm">
            <p className="text-muted-foreground leading-tight truncate">{inUS ? "Printed book" : "Digital book"}{inUS ? (printDeal ? ` · ${printDeal.label}` : "") : showOffer ? ` · ${offer.pct}% off` : ""}</p>
            <p className="font-semibold leading-tight">{inUS ? printNow : pdfNow}</p>
          </div>
          {inUS ? (
            <Button onClick={() => openPrintOrder("sticky_print")} disabled={cantBuy}>Order printed book</Button>
          ) : (
            <Button onClick={() => startDigital("sticky_pdf")} disabled={!!busy || cantBuy}>Get the PDF</Button>
          )}
          <button type="button" onClick={() => { cta(inUS ? "sticky_pdf_link" : "sticky_print_link"); scrollToPurchase(); }} className="text-xs text-primary underline whitespace-nowrap">{inUS ? `PDF ${pdfNow}` : "Printed (US)"}</button>
        </div>
      )}

      <BookReader
        open={readerOpen}
        onClose={() => {
          setReaderOpen(false);
          recordReading(storyId, { name: "reader_close", page: index });
          if (index >= total) setIndex(total - 1);
        }}
        title={title}
        author={author}
        pages={pages}
        index={index}
        onIndex={setIndex}
        watermarked={!purchased}
        onFix={locked ? undefined : (at) => openEditor("redraw", at)}
        endPanel={purchased ? undefined : (
          <div className="space-y-4">
            {buyPanel(`Keep ${title}`)}
            {!locked && (
              <button type="button" onClick={() => openEditor("redraw", 1)} className="w-full text-sm text-primary underline">
                Want to change a picture first? Redraw it free.
              </button>
            )}
          </div>
        )}
        lockedPanel={buyPanel("Get the book to read every page")}
      />

      <PrintOrderDialog
        open={printOpen}
        storyId={storyId ?? null}
        storyTitle={title}
        pageCount={printTier}
        onClose={() => setPrintOpen(false)}
        pdfCredit={pdfCredit}
        offerPct={printDeal?.pct}
        offerLabel={printDeal?.label}
        proofPages={pages.map((pg, i) => ({ imageUrl: pg.imageUrl ?? null, text: pg.text || pg.content || "", label: pageLabel(pg, i, total), locked: pg.locked }))}
        watermark={!purchased}
        onEditPages={locked ? undefined : () => {
          setPrintOpen(false);
          setEditorMode("view");
          setEditor(true);
        }}
        onEvent={(name) => recordReading(storyId, { name })}
        onCheckout={async (order) => {
          setBusy("print");
          await flushReading(true);
          try {
            await buyPrint(order);
          } catch (err) {
            setBusy(null);
            throw err;
          }
        }}
      />

      {storyId && (
        <FixAcrossPages
          open={!!fixAcross}
          onClose={() => setFixAcross(null)}
          storyId={storyId}
          pages={pages}
          fromPage={fixAcross?.from ?? index}
          initialIssue={fixAcross?.issue ?? ""}
          redrawsLeft={Math.max(0, (listItem?.regenerationLimit ?? config.story.regenerationLimit) - (listItem?.regenerationUsed ?? 0))}
          onPageImage={(n, url) => setPages((prev) => prev.map((p, i) => (Number(p.pageNumber ?? i) === n ? { ...p, imageUrl: url } : p)))}
          onUsage={(u) => setListItem((item) => (item ? {
            ...item,
            ...(u.regenerationLimit !== undefined ? { regenerationLimit: u.regenerationLimit } : {}),
            ...(u.regenerationUsed !== undefined && u.regenerationUsed !== null ? { regenerationUsed: u.regenerationUsed } : {}),
          } : item))}
        />
      )}

      <BookViewerDialog
        open={editor}
        loading={false}
        story={viewerStory}
        onClose={() => setEditor(false)}
        onStoryUpdate={(updated) => {
          setPages(updated.pages);
          setListItem((item) => (item ? {
            ...item,
            ...(updated.regenerationUsed !== undefined ? { regenerationUsed: updated.regenerationUsed } : {}),
            ...(updated.regenerationLimit !== undefined ? { regenerationLimit: updated.regenerationLimit } : {}),
          } : item));
        }}
        initialIndex={Math.min(index, total - 1)}
        initialMode={editorMode}
        onFixAcross={(issue, from) => {
          setEditor(false);
          setFixAcross({ issue, from });
        }}
      />
    </div>
  );
}
