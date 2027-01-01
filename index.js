require('dotenv').config();
// ============================================================================
// readon-sync — LexDay video render backend
// ============================================================================
// Endpoints (consumed by the Flutter app via ReadonSyncService):
//   POST /api/wrapped/monthly/:year/:month/render  → trigger async render
//   GET  /api/wrapped/monthly/:year/:month/share    → poll render status
//   POST /api/books/:bookId/finish                  → trigger book-finish render
//   GET  /api/books/:bookId/share                   → poll book share assets
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { renderVideo } = require('./lib/renderer');
const { authenticateUser } = require('./lib/auth');
const { pickRandomAudioUrl } = require('./lib/audio');

const app = express();
app.use(express.json());

// ── Supabase admin client (service role) ──────────────────────────────
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

// ── Health check ──────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ======================================================================
// MONTHLY WRAPPED
// ======================================================================

// POST /api/wrapped/monthly/:year/:month/render
// Triggers async video render for the authenticated user's monthly wrapped.
app.post('/api/wrapped/monthly/:year/:month/render', authenticateUser, async (req, res) => {
  const userId = req.userId;
  const month = parseInt(req.params.month, 10);
  const year = parseInt(req.params.year, 10);

  if (month < 1 || month > 12 || year < 2020) {
    return res.status(400).json({ error: 'Invalid month/year' });
  }

  try {
    // Upsert a pending record
    const { error: upsertError } = await supabase
      .from('monthly_wrapped_shares')
      .upsert(
        { user_id: userId, month, year, video_status: 'pending', updated_at: new Date().toISOString() },
        { onConflict: 'user_id,month,year' },
      );

    if (upsertError) {
      console.error('Upsert error:', upsertError);
      return res.status(500).json({ error: 'Database error' });
    }

    res.json({ status: 'pending' });

    // Fire-and-forget: gather data + render video
    renderMonthlyWrapped(userId, month, year).catch((err) => {
      console.error(`Render error for user=${userId} month=${month}/${year}:`, err);
    });
  } catch (err) {
    console.error('Render endpoint error:', err);
    res.status(500).json({ error: 'Internal error' });
  }
});

// GET /api/wrapped/monthly/:year/:month/share
// Returns the current render status + video/image URLs.
app.get('/api/wrapped/monthly/:year/:month/share', authenticateUser, async (req, res) => {
  const userId = req.userId;
  const month = parseInt(req.params.month, 10);
  const year = parseInt(req.params.year, 10);

  const { data, error } = await supabase
    .from('monthly_wrapped_shares')
    .select('video_url, image_url, video_status')
    .eq('user_id', userId)
    .eq('month', month)
    .eq('year', year)
    .maybeSingle();

  if (error) {
    console.error('Share query error:', error);
    return res.status(500).json({ error: 'Database error' });
  }

  if (!data) {
    return res.json({ status: 'none' });
  }

  res.json({
    status: data.video_status || 'none',
    videoUrl: data.video_url,
    imageUrl: data.image_url,
  });
});

// POST /api/wrapped/monthly/render-all
// Called by Supabase pg_cron on the 1st of each month at 2 AM.
// Renders monthly wrapped for ALL users who had reading sessions last month.
// Protected by service_role_key (not user JWT).
app.post('/api/wrapped/monthly/render-all', async (req, res) => {
  // Verify service role key
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Determine previous month
  const now = new Date();
  const month = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth(); // previous month (1-12)
  const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();

  const start = new Date(Date.UTC(year, month - 1, 1)).toISOString();
  const end = new Date(Date.UTC(month === 12 ? year + 1 : year, month === 12 ? 0 : month, 1)).toISOString();

  try {
    // Find all users who had at least one session last month
    const { data: sessions, error } = await supabase
      .from('reading_sessions')
      .select('user_id')
      .not('end_time', 'is', null)
      .gte('start_time', start)
      .lt('start_time', end);

    if (error) {
      console.error('render-all query error:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    const userIds = [...new Set((sessions || []).map((s) => s.user_id))];
    console.log(`render-all: ${userIds.length} users to render for ${month}/${year}`);

    res.json({ status: 'started', users: userIds.length, month, year });

    // Render sequentially to avoid overloading the server
    for (const userId of userIds) {
      try {
        // Upsert pending
        await supabase
          .from('monthly_wrapped_shares')
          .upsert(
            { user_id: userId, month, year, video_status: 'pending', updated_at: new Date().toISOString() },
            { onConflict: 'user_id,month,year' },
          );

        await renderMonthlyWrapped(userId, month, year);
        console.log(`render-all: done for user=${userId}`);
      } catch (err) {
        console.error(`render-all: failed for user=${userId}:`, err.message);
      }
    }

    console.log(`render-all: completed for ${month}/${year}`);
  } catch (err) {
    console.error('render-all error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal error' });
    }
  }
});

// ======================================================================
// BOOK FINISHED
// ======================================================================

// POST /api/books/:bookId/finish
app.post('/api/books/:bookId/finish', authenticateUser, async (req, res) => {
  const userId = req.userId;
  const bookId = req.params.bookId;

  try {
    // Mark as pending
    const { error } = await supabase
      .from('user_books')
      .update({ share_video_status: 'pending', updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('book_id', bookId);

    if (error) {
      console.error('Book finish update error:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    res.json({ status: 'pending' });

    // Fire-and-forget: render book-finished video
    renderBookFinished(userId, bookId).catch((err) => {
      console.error(`Book render error for user=${userId} book=${bookId}:`, err);
    });
  } catch (err) {
    console.error('Book finish endpoint error:', err);
    res.status(500).json({ error: 'Internal error' });
  }
});

// GET /api/books/:bookId/share
app.get('/api/books/:bookId/share', authenticateUser, async (req, res) => {
  const userId = req.userId;
  const bookId = req.params.bookId;

  const { data, error } = await supabase
    .from('user_books')
    .select('share_video_url, share_image_url, share_video_status')
    .eq('user_id', userId)
    .eq('book_id', bookId)
    .maybeSingle();

  if (error || !data) {
    return res.json({ status: 'none' });
  }

  res.json({
    status: data.share_video_status || 'none',
    videoUrl: data.share_video_url,
    imageUrl: data.share_image_url,
  });
});

// ======================================================================
// RENDER LOGIC
// ======================================================================

async function renderMonthlyWrapped(userId, month, year) {
  try {
    // 1. Update status → rendering
    await supabase
      .from('monthly_wrapped_shares')
      .update({ video_status: 'rendering', updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('month', month)
      .eq('year', year);

    // 2. Gather data from Supabase (same queries as Flutter MonthlyWrappedService)
    const inputProps = await gatherMonthlyData(userId, month, year);

    // 3. Render video (story format)
    const { videoUrl, imageUrl } = await renderVideo('MonthlyWrapped', {
      ...inputProps,
      format: 'story',
      audioUrl: pickRandomAudioUrl(),
    });

    // 4. Update with final URLs
    await supabase
      .from('monthly_wrapped_shares')
      .update({
        video_url: videoUrl,
        image_url: imageUrl,
        video_status: 'done',
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('month', month)
      .eq('year', year);

    console.log(`Monthly wrapped rendered: user=${userId} month=${month}/${year}`);
  } catch (err) {
    await supabase
      .from('monthly_wrapped_shares')
      .update({ video_status: 'error', updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('month', month)
      .eq('year', year);
    throw err;
  }
}

async function renderBookFinished(userId, bookId) {
  try {
    await supabase
      .from('user_books')
      .update({ share_video_status: 'rendering' })
      .eq('user_id', userId)
      .eq('book_id', bookId);

    const inputProps = await gatherBookData(userId, bookId);

    const { videoUrl, imageUrl } = await renderVideo('BookFinished', {
      ...inputProps,
      format: 'story',
      audioUrl: pickRandomAudioUrl(),
    });

    await supabase
      .from('user_books')
      .update({
        share_video_url: videoUrl,
        share_image_url: imageUrl,
        share_video_status: 'done',
      })
      .eq('user_id', userId)
      .eq('book_id', bookId);

    console.log(`Book finished rendered: user=${userId} book=${bookId}`);
  } catch (err) {
    await supabase
      .from('user_books')
      .update({ share_video_status: 'error' })
      .eq('user_id', userId)
      .eq('book_id', bookId);
    throw err;
  }
}

// ======================================================================
// DATA GATHERING
// ======================================================================

async function gatherMonthlyData(userId, month, year) {
  const start = new Date(Date.UTC(year, month - 1, 1)).toISOString();
  const end = new Date(Date.UTC(month === 12 ? year + 1 : year, month === 12 ? 0 : month, 1)).toISOString();

  // Parallel queries
  const [sessionsRes, booksFinishedRes, booksInProgressRes, badgesRes, prevMonthRes] = await Promise.all([
    // Completed sessions this month.
    // PAS d'embed books(...) ici : reading_sessions.book_id est TEXT sans FK
    // vers books.id (BIGINT), PostgREST renvoie donc PGRST200 — l'erreur était
    // avalée par `|| []` et la vidéo se rendait avec 0 min / 0 session.
    // Les infos livres sont résolues par une requête séparée plus bas.
    supabase
      .from('reading_sessions')
      .select('start_time, end_time, book_id')
      .eq('user_id', userId)
      .not('end_time', 'is', null)
      .gte('start_time', start)
      .lt('start_time', end)
      .order('start_time'),

    // Books finished this month
    supabase
      .from('user_books')
      .select('book_id')
      .eq('user_id', userId)
      .eq('status', 'finished')
      .gte('updated_at', start)
      .lt('updated_at', end),

    // Books currently in progress
    supabase
      .from('user_books')
      .select('book_id')
      .eq('user_id', userId)
      .eq('status', 'reading'),

    // Badges earned this month (colonne = unlocked_at ; earned_at n'existe pas)
    supabase
      .from('user_badges')
      .select('badge_id, badges(name, icon)')
      .eq('user_id', userId)
      .gte('unlocked_at', start)
      .lt('unlocked_at', end),

    // Previous month total minutes
    getPreviousMonthMinutes(userId, month, year),
  ]);

  // Une erreur sur la requête sessions doit FAIRE ÉCHOUER le rendu (status
  // 'error' en base) plutôt que produire une vidéo à zéro qui semble valide.
  if (sessionsRes.error) {
    throw new Error(`gatherMonthlyData sessions query failed: ${sessionsRes.error.message}`);
  }
  if (booksFinishedRes.error) console.error('gatherMonthlyData booksFinished error:', booksFinishedRes.error);
  if (booksInProgressRes.error) console.error('gatherMonthlyData booksInProgress error:', booksInProgressRes.error);
  if (badgesRes.error) console.error('gatherMonthlyData badges error:', badgesRes.error);

  const sessions = sessionsRes.data || [];
  const booksFinished = (booksFinishedRes.data || []).length;
  const booksInProgress = (booksInProgressRes.data || []).length;
  const badges = (badgesRes.data || []).map((b) => ({
    icon: b.badges?.icon || '',
    name: b.badges?.name || '',
  }));
  const prevMonthMinutes = prevMonthRes;

  // Infos livres — requête séparée (voir note ci-dessus sur l'absence de FK).
  const bookIdInts = [...new Set(
    sessions.map((s) => parseInt(s.book_id, 10)).filter(Number.isFinite),
  )];
  const bookInfoById = {};
  if (bookIdInts.length > 0) {
    const { data: books, error: booksErr } = await supabase
      .from('books')
      .select('id, title, author, cover_url')
      .in('id', bookIdInts);
    if (booksErr) console.error('gatherMonthlyData books query error:', booksErr);
    for (const b of books || []) {
      bookInfoById[String(b.id)] = { title: b.title, author: b.author, cover_url: b.cover_url };
    }
  }

  // Aggregate session stats
  const daysInMonth = new Date(year, month, 0).getDate();
  const dailyMinutes = new Array(daysInMonth).fill(0);
  let totalMinutes = 0;
  let longestSessionMinutes = 0;
  const dayOfWeekTotals = {};
  const bookMinutes = {};
  const bookInfos = {};

  for (const s of sessions) {
    const st = new Date(s.start_time);
    const et = new Date(s.end_time);
    const dur = Math.floor((et - st) / 60000);
    if (dur <= 0) continue;

    totalMinutes += dur;
    if (dur > longestSessionMinutes) longestSessionMinutes = dur;

    const day = st.getUTCDate();
    if (day >= 1 && day <= daysInMonth) dailyMinutes[day - 1] += dur;

    const wd = st.getUTCDay() === 0 ? 7 : st.getUTCDay(); // 1=Mon..7=Sun
    dayOfWeekTotals[wd] = (dayOfWeekTotals[wd] || 0) + dur;

    const bookId = s.book_id;
    bookMinutes[bookId] = (bookMinutes[bookId] || 0) + dur;
    if (!bookInfos[bookId] && bookInfoById[bookId]) bookInfos[bookId] = bookInfoById[bookId];
  }

  // Best day of week
  let bestDayWeekday = 7;
  let bestDayVal = 0;
  for (const [wd, mins] of Object.entries(dayOfWeekTotals)) {
    if (mins > bestDayVal) {
      bestDayVal = mins;
      bestDayWeekday = parseInt(wd, 10);
    }
  }

  // Top book
  let topBook = undefined;
  const bookEntries = Object.entries(bookMinutes);
  if (bookEntries.length > 0) {
    const [topBookId, topBookMins] = bookEntries.reduce((a, b) => (a[1] >= b[1] ? a : b));
    const info = bookInfos[topBookId];
    topBook = {
      title: info?.title || 'Livre inconnu',
      author: info?.author || '',
      totalMinutes: topBookMins,
    };
  }

  const avgSessionMinutes = sessions.length > 0 ? Math.floor(totalMinutes / sessions.length) : 0;

  // VS last month
  let vsLastMonthPercent = 0;
  if (prevMonthMinutes > 0) {
    vsLastMonthPercent = Math.round(((totalMinutes - prevMonthMinutes) / prevMonthMinutes) * 100);
  } else if (totalMinutes > 0) {
    vsLastMonthPercent = 100;
  }

  // Flow data
  const flowData = await getFlowData(userId, start, end, daysInMonth);

  return {
    month,
    year,
    totalMinutes,
    sessions: sessions.length,
    avgSessionMinutes,
    booksFinished,
    booksInProgress,
    longestSessionMinutes,
    bestDayWeekday,
    longestFlow: flowData.longest,
    currentFlow: flowData.current,
    topBook,
    vsLastMonthPercent,
    dailyMinutes,
    badges,
  };
}

async function getPreviousMonthMinutes(userId, month, year) {
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear = month === 1 ? year - 1 : year;
  const prevStart = new Date(Date.UTC(prevYear, prevMonth - 1, 1)).toISOString();
  const prevEnd = new Date(Date.UTC(prevMonth === 12 ? prevYear + 1 : prevYear, prevMonth === 12 ? 0 : prevMonth, 1)).toISOString();

  const { data } = await supabase
    .from('reading_sessions')
    .select('start_time, end_time')
    .eq('user_id', userId)
    .not('end_time', 'is', null)
    .gte('start_time', prevStart)
    .lt('start_time', prevEnd);

  let total = 0;
  for (const s of data || []) {
    total += Math.floor((new Date(s.end_time) - new Date(s.start_time)) / 60000);
  }
  return total;
}

async function getFlowData(userId, start, end, daysInMonth) {
  const { data } = await supabase
    .from('reading_sessions')
    .select('end_time')
    .eq('user_id', userId)
    .not('end_time', 'is', null)
    .gte('start_time', start)
    .lt('start_time', end);

  const readDays = new Set();
  for (const s of data || []) {
    readDays.add(new Date(s.end_time).getUTCDate());
  }

  let longest = 0;
  let current = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (readDays.has(d)) {
      current++;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }

  let currentFlow = 0;
  for (let d = daysInMonth; d >= 1; d--) {
    if (readDays.has(d)) {
      currentFlow++;
    } else if (currentFlow > 0) {
      break;
    }
  }

  return { longest, current: currentFlow };
}

async function gatherBookData(userId, bookId) {
  const [bookRes, sessionsRes] = await Promise.all([
    supabase
      .from('books')
      .select('title, author, cover_url, page_count')
      .eq('id', bookId)
      .maybeSingle(),
    supabase
      .from('reading_sessions')
      .select('start_time, end_time, start_page, end_page')
      .eq('user_id', userId)
      .eq('book_id', bookId)
      .not('end_time', 'is', null)
      .order('start_time'),
  ]);

  if (bookRes.error) {
    console.error('gatherBookData books query error:', bookRes.error);
  }
  if (sessionsRes.error) {
    console.error('gatherBookData sessions query error:', sessionsRes.error);
  }
  console.log(`gatherBookData user=${userId} book=${bookId} bookFound=${!!bookRes.data} sessions=${(sessionsRes.data || []).length}`);

  const book = bookRes.data;
  const sessions = sessionsRes.data || [];

  let totalMinutes = 0;
  let pagesRead = 0;
  for (const s of sessions) {
    totalMinutes += Math.floor((new Date(s.end_time) - new Date(s.start_time)) / 60000);
    pagesRead += Math.max(0, (s.end_page || 0) - (s.start_page || 0));
  }

  const formatTime = (min) => {
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h === 0) return `${m}min`;
    return m > 0 ? `${h}h ${m}min` : `${h}h`;
  };

  const formatDate = (iso) => {
    const d = new Date(iso);
    const months = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Aoû', 'Sep', 'Oct', 'Nov', 'Déc'];
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
  };

  return {
    title: book?.title || 'Livre inconnu',
    author: book?.author || '',
    coverUrl: book?.cover_url || '',
    pagesRead,
    totalPages: book?.page_count || pagesRead,
    readingTime: formatTime(totalMinutes),
    sessions: sessions.length,
    startDate: sessions.length > 0 ? formatDate(sessions[0].start_time) : '',
    endDate: sessions.length > 0 ? formatDate(sessions[sessions.length - 1].end_time) : '',
    dominantColor: '#D97706',
    secondaryColor: '#92400E',
    seed: bookId,
  };
}

// ── Start server ──────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`readon-sync listening on port ${PORT}`);
});
