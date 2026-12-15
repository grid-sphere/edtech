import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Users, Search, X, Loader, AlertTriangle, ShieldOff, ShieldCheck, Mail, UserPlus } from 'lucide-react';
import { fetchAPI } from '../../services/api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import Button from '../ui/Button.jsx';

/**
 * How long ago, in words.
 *
 * "3d ago" beats a timestamp for the question this table answers — a teacher
 * scanning for students who have gone quiet is comparing recency, not reading
 * dates. The exact date stays in the title attribute for when it matters.
 */
function ago(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const mins = ms / 60000;
  if (mins < 1) return 'just now';
  if (mins < 60) return `${Math.floor(mins)}m ago`;
  const hours = mins / 60;
  if (hours < 24) return `${Math.floor(hours)}h ago`;
  const days = hours / 24;
  if (days < 30) return `${Math.floor(days)}d ago`;
  const months = days / 30;
  if (months < 12) return `${Math.floor(months)}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

const fullDate = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

/** "12 Dec 26, 3:40 pm" — when an enrolment happened, to the minute. */
const enrolledAt = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-GB', {
        day: 'numeric', month: 'short', year: '2-digit', hour: 'numeric', minute: '2-digit', hour12: true,
      })
    : '—';

/**
 * How an enrolment came about, as the pill shows it.
 *
 * `enrolled_via` comes from the server: stored for new enrolments, classified
 * from the payment record for older ones.
 */
const VIA = {
  payu: { label: 'Online · PayU', tone: 'green' },
  razorpay: { label: 'Online · Razorpay', tone: 'green' },
  paid: { label: 'Paid online', tone: 'green' },
  cash: { label: 'Cash', tone: 'amber' },
  complimentary: { label: 'Complimentary', tone: 'grey' },
  free: { label: 'Free course', tone: 'grey' },
  free_or_granted: { label: 'Free / granted', tone: 'grey' },
};
const via = (r) => VIA[r.enrolled_via] || { label: '—', tone: 'grey' };

/** Days since a timestamp, or null when it never happened. */
function daysSince(iso) {
  if (!iso) return null;
  return (Date.now() - new Date(iso).getTime()) / 86_400_000;
}

/**
 * Who is enrolled in what, and when they were last here.
 *
 * One row per enrolment rather than per student: a student taking three
 * subjects appears three times, because "enrolled in which course" is the
 * question and collapsing them would hide the answer.
 */
export default function StudentDirectory({ courses: allCourses = [], grantRequest = 0 }) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [rows, setRows] = useState([]);
  const [sortBy, setSortBy] = useState('attention');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [courseFilter, setCourseFilter] = useState('');
  const [revokingId, setRevokingId] = useState(null);
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  /*
   * Selection, keyed by enrolment id.
   *
   * Not by student: the same person can hold several enrolments, and revoking
   * "a student" would have to guess which course was meant. The row is the
   * unit of action because the row is what the teacher is looking at.
   *
   * Attempt-only rows have no enrolment id and are deliberately unselectable —
   * there is nothing to revoke or restore, so including them would build a
   * selection where half the actions silently skip half the rows.
   */
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState(null);
  /*
   * Two views over the same rows.
   *
   * Seven columns plus a checkbox scrolled horizontally on a desktop and was
   * unreadable on a phone, because it was answering two unrelated questions at
   * once: "how is this student doing in the course" and "what happened at the
   * till". Splitting them lets each stay narrow.
   *
   * It also resolves what to do with a payment attempt that never became an
   * enrolment. Those rows had no sensible place in a student list — no access,
   * no progress, no enrolment date — and they are the whole point of the
   * payments view.
   */
  const [view, setView] = useState('students');

  const loadRows = async () => {
    const data = await fetchAPI('/analytics/students');
    return data?.students ?? [];
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const next = await loadRows();
        if (!cancelled) setRows(next);
      } catch (err) {
        if (!cancelled) setError(err.message || 'Could not load the student list.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  /*
   * After a grant by email: say so in the section's own status line, and show
   * the new row. A failed grant is shown inside the form instead, beside the
   * fields it is about, rather than up above the filters.
   */
  const onGranted = async (message) => {
    setActionError('');
    setActionMessage(message);
    try {
      setRows(await loadRows());
      setError('');
      setLoading(false);
    } catch {
      // The grant itself succeeded; a stale list is the lesser problem.
    }
  };

  const revokeAccess = async (r) => {
    if (!r.enrollment_id || r.status !== 'active') return;
    const student = r.student_name || 'this student';
    const course = r.course_title || 'this course';
    if (!window.confirm(`Revoke access for ${student} to "${course}"? Their enrollment and payment history will be kept.`)) return;

    setRevokingId(r.enrollment_id);
    setActionError('');
    setActionMessage('');
    try {
      await fetchAPI(`/analytics/enrollments/${encodeURIComponent(r.enrollment_id)}/revoke`, {
        method: 'POST',
      });
      setRows((current) => current.map((row) =>
        row.enrollment_id === r.enrollment_id
          ? { ...row, status: 'inactive' }
          : row
      ));
      setActionMessage(`Access revoked for ${student} — ${course}.`);
    } catch (err) {
      setActionError(err.message || 'Could not revoke access. Please try again.');
    } finally {
      setRevokingId(null);
    }
  };

  const grantAccess = async (r) => {
    if (!r.enrollment_id || !['inactive', 'revoked'].includes(String(r.status || '').toLowerCase())) return;
    const student = r.student_name || 'this student';
    const course = r.course_title || 'this course';
    if (!window.confirm(`Grant access again to ${student} for "${course}"? Existing payment and learning history will be kept.`)) return;

    setRevokingId(r.enrollment_id);
    setActionError('');
    setActionMessage('');
    try {
      await fetchAPI(`/analytics/enrollments/${encodeURIComponent(r.enrollment_id)}/grant`, {
        method: 'POST',
      });
      setRows((current) => current.map((row) =>
        row.enrollment_id === r.enrollment_id
          ? { ...row, status: 'active' }
          : row
      ));
      setActionMessage(`Access granted again for ${student} — ${course}.`);
    } catch (err) {
      setActionError(err.message || 'Could not grant access. Please try again.');
    } finally {
      setRevokingId(null);
    }
  };

  const toggleOne = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  /**
   * Apply one action to every selected row that it makes sense for.
   *
   * Sequential, not Promise.all: these are writes against the same few rows,
   * and firing twenty at once gives the server no chance to reject the
   * twentieth for a reason caused by the first. It is also the only way to
   * report honest progress.
   *
   * Failures are counted rather than thrown. Stopping halfway through a bulk
   * revoke leaves the teacher with no idea which half happened.
   */
  const runBulk = async (kind) => {
    const verb = kind === 'revoke' ? 'Revoke' : 'Grant';
    const eligible = rows.filter((r) =>
      selected.has(r.enrollment_id) &&
      (kind === 'revoke'
        ? r.status === 'active'
        : ['inactive', 'revoked'].includes(String(r.status || '').toLowerCase()))
    );

    if (eligible.length === 0) {
      setActionError(`None of the selected rows can be ${kind === 'revoke' ? 'revoked' : 'granted'} — check their current access.`);
      return;
    }

    const skipped = selected.size - eligible.length;
    const warning = skipped > 0 ? `\n\n${skipped} selected row(s) are already in that state and will be skipped.` : '';
    if (!window.confirm(`${verb} access for ${eligible.length} enrolment(s)?${warning}`)) return;

    setBulkBusy(true);
    setActionError('');
    setActionMessage('');
    let done = 0;
    const failed = [];

    for (const r of eligible) {
      setBulkProgress(`${verb.toLowerCase().replace(/e$/, 'ing')} ${done + 1} of ${eligible.length}…`);
      try {
        await fetchAPI(`/analytics/enrollments/${encodeURIComponent(r.enrollment_id)}/${kind}`, {
          method: 'POST',
        });
        const nextStatus = kind === 'revoke' ? 'inactive' : 'active';
        setRows((cur) => cur.map((row) =>
          row.enrollment_id === r.enrollment_id ? { ...row, status: nextStatus } : row
        ));
        done++;
      } catch (err) {
        failed.push(`${r.student_name}: ${err.message || 'failed'}`);
      }
    }

    setBulkBusy(false);
    setBulkProgress(null);
    setSelected(new Set());
    setActionMessage(`${verb}d access for ${done} enrolment(s).`);
    if (failed.length) setActionError(`${failed.length} failed — ${failed.slice(0, 3).join('; ')}`);
  };

  const courses = useMemo(() => {
    const seen = new Map();
    for (const r of rows) if (!seen.has(r.course_id)) seen.set(r.course_id, r.course_title);
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (courseFilter && r.course_id !== courseFilter) return false;
      if (!q) return true;
      return (
        r.student_name?.toLowerCase().includes(q) ||
        r.student_email?.toLowerCase().includes(q) ||
        r.student_phone?.includes(q) ||
        r.course_title?.toLowerCase().includes(q)
      );
    });
  }, [rows, query, courseFilter]);

  /*
   * Students: anyone actually enrolled.
   * Payments: anyone who has ever reached checkout, enrolled or not.
   *
   * A row can legitimately appear in both — a student who paid and is studying
   * is a fact about their access and a fact about a sale. Forcing it into one
   * would mean one of the two views lied about its own total.
   */
  const shown = useMemo(() => {
    const list = view === 'payments'
      ? filtered.filter((r) => Number(r.payment_attempts || 0) > 0)
      : filtered.filter((r) => r.enrollment_id);
    // "Needs attention" keeps the server's order: unfinished payments, then
    // students who never signed in. "Newest" answers "who enrolled lately".
    if (sortBy !== 'newest') return list;
    const at = (r) => new Date((view === 'payments' ? r.last_attempt_at : r.enrolled_at) || 0).getTime();
    return [...list].sort((a, b) => at(b) - at(a));
  }, [filtered, view, sortBy]);

  const counts = useMemo(() => ({
    students: filtered.filter((r) => r.enrollment_id).length,
    payments: filtered.filter((r) => Number(r.payment_attempts || 0) > 0).length,
    unfinished: filtered.filter((r) => ['created', 'failed'].includes(String(r.last_payment_status || '').toLowerCase())).length,
  }), [filtered]);

  /*
   * The rows a checkbox can apply to, among those currently shown.
   *
   * Scoped to `filtered` rather than `rows` so select-all means "everything I
   * can see". Selecting rows hidden behind a search is how a bulk revoke
   * reaches a class the teacher was not even looking at.
   */
  const selectableShown = useMemo(
    () => shown.filter((r) => r.enrollment_id),
    [shown]
  );

  /*
   * Drop selections that have scrolled out of scope.
   *
   * Without this, selecting ten rows and then typing in the search box leaves
   * them selected but invisible — and the action bar still says ten, so a
   * revoke hits rows the teacher can no longer see.
   */
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(selectableShown.map((r) => r.enrollment_id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [selectableShown]);

  // Counted from all rows, not the filtered view: a summary that changes as
  // you type is describing your search, not your class.
  const neverLoggedIn = useMemo(
    () => new Set(rows.filter((r) => !r.last_login).map((r) => r.student_id)).size,
    [rows]
  );
  const uniqueStudents = useMemo(
    () => new Set(rows.map((r) => r.student_id)).size,
    [rows]
  );

  // The page header's "Give course access" opens Access management by bumping
  // grantRequest. Adjusted during render, as React advises, not in an effect.
  const [seenGrantRequest, setSeenGrantRequest] = useState(grantRequest);
  if (grantRequest !== seenGrantRequest) {
    setSeenGrantRequest(grantRequest);
    if (isAdmin) setView('access');
  }

  const head = (
    <>
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <Users size={20} strokeWidth={3} />
        <h2 className="font-black text-lg md:text-xl uppercase">Students</h2>
        <span className="ml-auto text-xs font-bold text-gray-500">
          {!loading && !error && (
            <>{uniqueStudents} student{uniqueStudents === 1 ? '' : 's'} · {rows.length} enrolment{rows.length === 1 ? '' : 's'}</>
          )}
        </span>
      </div>
    </>
  );

  /*
   * Three views, underlined like the curriculum tabs rather than boxed —
   * these switch what the section is about, which is a navigation act, not a
   * filter sitting alongside the search box. So they sit above the filters,
   * which belong to the two lists and are not shown for Access management.
   *
   * Access management is admin only: it reaches any registered account, not
   * just the ones enrolled in this teacher's courses.
   */
  const tabs = (
    <div className="mb-3 flex items-stretch gap-6 overflow-x-auto border-b-2 border-black">
      {[
        ['students', 'Students', counts.students],
        ['payments', 'Payments', counts.payments],
        ...(isAdmin ? [['access', 'Access management', null]] : []),
      ].map(([id, label, n]) => (
        <button
          key={id}
          type="button"
          onClick={() => setView(id)}
          aria-current={view === id ? 'page' : undefined}
          className={`relative shrink-0 px-1 pt-1 pb-2.5 text-sm font-bold transition-colors ${
            view === id ? 'text-black' : 'text-gray-400 hover:text-gray-600'
          }`}
        >
          {label}
          {n !== null && !loading && !error && (
            <span className={`ml-1.5 text-xs font-black tabular-nums ${view === id ? 'text-black/40' : 'text-gray-300'}`}>
              {n}
            </span>
          )}
          {/* Unfinished payments are the actionable number, so it is called
              out on the tab rather than waiting to be discovered inside. */}
          {id === 'payments' && counts.unfinished > 0 && (
            <span className="ml-1.5 rounded-full bg-[#F26B4D] px-1.5 py-0.5 text-[10px] font-black text-white">
              {counts.unfinished} unfinished
            </span>
          )}
          <span
            aria-hidden="true"
            className={`absolute left-0 right-0 bottom-0 h-[3px] rounded-full ${view === id ? 'bg-[#F26B4D]' : 'bg-transparent'}`}
          />
        </button>
      ))}
    </div>
  );

  /*
   * Hidden rather than unmounted on the other tabs, and placed third in both
   * returns below, so switching tabs — or the list finishing loading — keeps
   * the email, the account found and a half-filled form.
   */
  const accessPanel = isAdmin && (
    <div hidden={view !== 'access'}>
      <AccessManager courses={allCourses} onGranted={onGranted} />
    </div>
  );

  const status = actionMessage && (
    <p role="status" className="mb-3 rounded-lg border-2 border-black bg-[#A7E2D1] p-2 text-sm font-bold text-black">
      {actionMessage}
    </p>
  );

  const frame = 'border-[3px] border-black rounded-2xl bg-white p-4 md:p-6 shadow-[6px_6px_0px_0px_#111]';

  /*
   * Access management does not depend on the list, so it is reachable while
   * the list loads or after it fails — a failed list request must not take
   * away the one way to fix a student's access by hand.
   */
  if (loading || error || view === 'access') {
    return (
      <section className={frame}>
        {head}
        {tabs}
        {accessPanel}
        {view !== 'access' && status}
        {view === 'access' && isAdmin ? null : loading ? (
          <div className="flex items-center justify-center gap-2 py-12 font-bold text-gray-500">
            <Loader size={18} className="animate-spin" /> Loading students...
          </div>
        ) : (
          <div className="p-4 border-2 border-red-500 bg-red-50 rounded-xl font-bold text-red-700 text-sm">
            {error}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={frame}>
      {head}
      {tabs}
      {accessPanel}

      {neverLoggedIn > 0 && (
        <p className="flex items-center gap-1.5 text-xs font-bold text-[#F26B4D] mb-3">
          <AlertTriangle size={13} strokeWidth={3} />
          {neverLoggedIn} student{neverLoggedIn === 1 ? ' has' : 's have'} never signed in
        </p>
      )}

      {actionError && (
        <p role="alert" className="mb-3 rounded-lg border-2 border-red-500 bg-red-50 p-2 text-sm font-bold text-red-700">
          {actionError}
        </p>
      )}
      {status}

      {/* ------------------------------------------------------------ filters */}
      <div className="flex flex-col sm:flex-row gap-2 mb-4">
        <div className="relative flex-1">
          <Search size={15} strokeWidth={3} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name, email, mobile or course"
            className="w-full pl-9 pr-9 py-2 rounded-xl border-2 border-black font-medium text-sm focus:outline-none focus:shadow-[3px_3px_0px_0px_#F26B4D]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-full text-gray-400 hover:text-black"
            >
              <X size={14} strokeWidth={3} />
            </button>
          )}
        </div>

        <select
          value={courseFilter}
          onChange={(e) => setCourseFilter(e.target.value)}
          className="px-3 py-2 rounded-xl border-2 border-black font-bold text-sm bg-white"
        >
          <option value="">All courses</option>
          {courses.map(([id, title]) => (
            <option key={id} value={id}>{title}</option>
          ))}
        </select>

        <select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value)}
          aria-label="Sort"
          className="px-3 py-2 rounded-xl border-2 border-black font-bold text-sm bg-white"
        >
          <option value="attention">Needs attention first</option>
          <option value="newest">Newest first</option>
        </select>
      </div>

      {shown.length === 0 ? (
        <p className="py-10 text-center font-bold text-sm text-gray-500">
          {rows.length === 0
            ? 'Nobody has enrolled in your courses yet.'
            : 'No students match that search.'}
        </p>
      ) : (
        <>
          {/*
            The action bar.
            --------------------------------------------------------------
            Actions live here rather than one button per row, because the thing
            a teacher does at the end of term is revoke thirty enrolments, not
            one — and thirty confirmation dialogs is not a feature.

            It only appears once something is selected. A permanently visible
            toolbar of disabled buttons is a worse default: it occupies the top
            of the table saying "no" before anyone has asked for anything.
          */}
          {selected.size > 0 && (
            <div className="sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-2 rounded-xl border-2 border-black bg-[#F9E076] px-3 py-2 shadow-[3px_3px_0px_0px_#111]">
              <span className="font-black text-sm">
                {selected.size} selected
              </span>

              <button
                type="button"
                onClick={() => runBulk('revoke')}
                disabled={bulkBusy}
                className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#F26B4D] px-2.5 py-1 text-xs font-black text-white disabled:opacity-50"
              >
                <ShieldOff size={12} /> Revoke access
              </button>

              <button
                type="button"
                onClick={() => runBulk('grant')}
                disabled={bulkBusy}
                className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#18794E] px-2.5 py-1 text-xs font-black text-white disabled:opacity-50"
              >
                <ShieldCheck size={12} /> Grant access
              </button>

              {/* Opens one draft addressed to everyone selected. BCC, not To:
                  a teacher mailing thirty students should not hand each of them
                  the other twenty-nine addresses. */}
              <a
                href={`mailto:?bcc=${encodeURIComponent(
                  [...new Set(rows.filter((r) => selected.has(r.enrollment_id)).map((r) => r.student_email).filter(Boolean))].join(',')
                )}`}
                className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-white px-2.5 py-1 text-xs font-black"
              >
                <Mail size={12} /> Email selected
              </a>

              <button
                type="button"
                onClick={() => setSelected(new Set())}
                disabled={bulkBusy}
                className="ml-auto inline-flex items-center gap-1 rounded-lg border-2 border-black bg-white px-2.5 py-1 text-xs font-black disabled:opacity-50"
              >
                <X size={12} /> Clear
              </button>

              {bulkBusy && (
                <span className="flex w-full items-center gap-1.5 text-xs font-bold">
                  <Loader size={12} className="animate-spin" /> {bulkProgress}
                </span>
              )}
            </div>
          )}

          {/* --------------------------------------------------- desktop table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left border-b-2 border-black">
                  <th className="py-2 pr-2 w-8">
                    {/*
                      Select-all applies to what is on screen, not to every row
                      loaded — with a search or course filter active, selecting
                      rows the teacher cannot see is how a bulk revoke hits the
                      wrong class.
                    */}
                    <input
                      type="checkbox"
                      aria-label="Select all shown"
                      className="h-4 w-4 accent-black"
                      checked={selectableShown.length > 0 && selectableShown.every((r) => selected.has(r.enrollment_id))}
                      ref={(el) => {
                        if (el) {
                          const n = selectableShown.filter((r) => selected.has(r.enrollment_id)).length;
                          el.indeterminate = n > 0 && n < selectableShown.length;
                        }
                      }}
                      onChange={(e) => {
                        setSelected((prev) => {
                          const next = new Set(prev);
                          for (const r of selectableShown) {
                            if (e.target.checked) next.add(r.enrollment_id);
                            else next.delete(r.enrollment_id);
                          }
                          return next;
                        });
                      }}
                    />
                  </th>
                  <th className="py-2 pr-3 font-black uppercase text-xs">Student</th>
                  <th className="py-2 pr-3 font-black uppercase text-xs">Course</th>
                  {view === 'students' ? (
                    <>
                      <th className="py-2 pr-3 font-black uppercase text-xs">Enrolled</th>
                      <th className="py-2 pr-3 font-black uppercase text-xs">Access</th>
                      <th className="py-2 pr-2 font-black uppercase text-xs">Last login</th>
                    </>
                  ) : (
                    <>
                      <th className="py-2 pr-3 font-black uppercase text-xs">Payment</th>
                      <th className="py-2 pr-3 font-black uppercase text-xs">Attempts</th>
                      <th className="py-2 pr-3 font-black uppercase text-xs">Amount</th>
                      <th className="py-2 pr-2 font-black uppercase text-xs">Last tried</th>
                    </>
                  )}
                  <th className="py-2 font-black uppercase text-xs">Actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <StudentRow
                    key={r.enrollment_id ?? `${r.student_id}-${r.course_id}`}
                    r={r}
                    view={view}
                    onRevoke={revokeAccess}
                    onGrant={grantAccess}
                    revoking={revokingId === r.enrollment_id}
                    checked={selected.has(r.enrollment_id)}
                    onToggle={() => toggleOne(r.enrollment_id)}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* ---------------------------------------------------- mobile cards */}
          <div className="md:hidden flex flex-col gap-2">
            {shown.map((r) => (
              <StudentCard
                key={r.enrollment_id ?? `${r.student_id}-${r.course_id}`}
                r={r}
                view={view}
                onRevoke={revokeAccess}
                onGrant={grantAccess}
                revoking={revokingId === r.enrollment_id}
                checked={selected.has(r.enrollment_id)}
                onToggle={() => toggleOne(r.enrollment_id)}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** Shared derivation so the table and the cards cannot disagree. */
function useRowState(r) {
  const lapsed = r.expires_at && new Date(r.expires_at) <= new Date();
  const stale = daysSince(r.last_login);
  const status = String(r.status || '').toLowerCase();
  const accessLabel = status !== 'active'
    ? (status === 'inactive' || status === 'revoked' ? 'Access revoked / inactive' : status || 'Unknown')
    : (r.payment_status && r.payment_status !== 'completed' && Number(r.amount_paid) > 0
        ? `Payment ${r.payment_status}`
        : r.expires_at
          ? (lapsed ? 'Expired' : new Date(r.expires_at).toLocaleDateString())
          : 'Lifetime');
  /*
   * Payment, derived separately from access.
   *
   * These were one column and they answer different questions. Access is "can
   * they open the course right now"; payment is "what happened at the till".
   * A student can have paid and had access revoked, or be studying free, or
   * have tried to pay three times and failed — and the merged label could only
   * ever say one of those things.
   *
   * The order matters: an abandoned or failed attempt outranks a completed one
   * in the display, because a row with both means they paid once and have since
   * tried again and got stuck, which is the thing worth seeing.
   */
  const paidAmount = Number(r.paid_amount ?? r.amount_paid ?? 0);
  const last = String(r.last_payment_status || '').toLowerCase();
  const attempts = Number(r.payment_attempts || 0);

  let payment;
  if (last === 'created') {
    // Written when checkout opens, never advanced. They started and walked away.
    payment = { label: 'Abandoned', tone: 'amber', detail: 'Started checkout, never completed' };
  } else if (last === 'failed') {
    payment = { label: 'Failed', tone: 'red', detail: `${r.failed_attempts || 1} failed attempt(s)` };
  } else if (last === 'completed' || paidAmount > 0) {
    payment = {
      label: paidAmount > 0 ? `Paid ₹${paidAmount.toLocaleString('en-IN')}` : 'Paid',
      tone: 'green',
      detail: r.paid_at ? `Paid ${ago(r.paid_at)}` : null,
    };
  } else if (r.enrolled_without_payment) {
    payment = { label: 'Free / granted', tone: 'grey', detail: 'Enrolled without a payment' };
  } else {
    payment = { label: '—', tone: 'grey', detail: null };
  }

  return {
    lapsed,
    accessLabel,
    lastLogin: r.last_login ? ago(r.last_login) : 'Never',
    // Highlighted rather than merely stated: never, or quiet for a fortnight.
    // Both are the teacher's cue to reach out, which is the point of the column.
    lastLoginWarning: !r.last_login || (stale !== null && stale > 14),
    payment,
    attempts,
    // No enrolment row at all — they exist in this table only because they
    // tried to pay. There is nothing to revoke, and the useful action is to
    // contact them.
    attemptOnly: !r.enrollment_id,
  };
}

/** Colour for a payment pill. Kept out of the row so both views match. */
const PAY_TONE = {
  green: 'bg-[#A7E2D1] text-[#04342C]',
  amber: 'bg-[#F9E076] text-[#412402]',
  red: 'bg-[#F7C1C1] text-[#501313]',
  grey: 'bg-gray-100 text-gray-600',
};

function StudentRow({ r, view, onRevoke, onGrant, revoking, checked, onToggle }) {
  const { lapsed, accessLabel, lastLogin, lastLoginWarning, payment, attempts, attemptOnly } =
    useRowState(r);

  return (
    <tr className={`border-b border-gray-200 last:border-b-0 hover:bg-gray-50 ${checked ? 'bg-[#FFF9E0]' : ''}`}>
      <td className="py-2.5 pr-2">
        {/* Attempt-only rows have no enrolment, so there is nothing a bulk
            action could do to them. An empty cell is more honest than a
            checkbox that silently does nothing when ticked. */}
        {attemptOnly ? (
          <span className="block h-4 w-4" aria-hidden="true" />
        ) : (
          <input
            type="checkbox"
            className="h-4 w-4 accent-black"
            checked={checked}
            onChange={onToggle}
            aria-label={`Select ${r.student_name} — ${r.course_title}`}
          />
        )}
      </td>
      <td className="py-2.5 pr-3">
        <div className="font-bold">{r.student_name}</div>
        <div className="text-xs text-gray-500 break-all">{r.student_email}</div>
        {r.student_phone && <div className="text-xs text-gray-500">{r.student_phone}</div>}
      </td>
      <td className="py-2.5 pr-3">
        <div className="font-medium">{r.course_title}</div>
        {r.parent_course_title && (
          <div className="text-xs text-gray-500">in {r.parent_course_title}</div>
        )}
        {r.class_level && (
          <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded-full border border-black text-[10px] font-bold bg-[#F9E076]">
            {r.class_level}
          </span>
        )}
      </td>
      {view === 'students' ? (
        <>
          {/* When and how, side by side: the question an admin asks about a
              new name in the list is "when did they join, and did they pay". */}
          <td className="py-2.5 pr-3 whitespace-nowrap">
            <div className="font-bold" title={fullDate(r.enrolled_at)}>{enrolledAt(r.enrolled_at)}</div>
            <EnrolledVia r={r} />
          </td>
          <td className="py-2.5 pr-3 whitespace-nowrap">
            <span className={`font-bold ${lapsed ? 'text-[#E63946]' : ''}`}>{accessLabel}</span>
          </td>
          <td className="py-2.5 pr-2 whitespace-nowrap" title={fullDate(r.last_login)}>
            <span className={`font-bold ${lastLoginWarning ? 'text-[#F26B4D]' : ''}`}>{lastLogin}</span>
          </td>
        </>
      ) : (
        <>
          <td className="py-2.5 pr-3 whitespace-nowrap" title={payment.detail || undefined}>
            <span className={`inline-block rounded-full border border-black/15 px-2 py-0.5 text-[11px] font-black ${PAY_TONE[payment.tone]}`}>
              {payment.label}
            </span>
          </td>
          <td className="py-2.5 pr-3 whitespace-nowrap tabular-nums">
            {attempts || '—'}
            {/* Only worth breaking down when something went wrong. */}
            {(r.failed_attempts > 0 || r.abandoned_attempts > 0) && (
              <div className="text-[11px] font-medium text-gray-500">
                {[
                  r.failed_attempts > 0 ? `${r.failed_attempts} failed` : null,
                  r.abandoned_attempts > 0 ? `${r.abandoned_attempts} abandoned` : null,
                ].filter(Boolean).join(', ')}
              </div>
            )}
          </td>
          <td className="py-2.5 pr-3 whitespace-nowrap tabular-nums font-bold">
            {Number(r.paid_amount ?? 0) > 0 ? `₹${Number(r.paid_amount).toLocaleString('en-IN')}` : '—'}
          </td>
          <td className="py-2.5 pr-2 whitespace-nowrap" title={fullDate(r.last_attempt_at)}>
            {r.last_attempt_at ? ago(r.last_attempt_at) : '—'}
          </td>
        </>
      )}
      <td className="py-2.5 whitespace-nowrap">
        {/*
          An attempt-only row has no enrolment, so there is nothing to revoke or
          restore. Offering a disabled Revoke button would say "you may not do
          this", when the truth is there is nothing to do it to — emailing them
          is the action that exists.
        */}
        {attemptOnly ? (
          <a
            href={`mailto:${r.student_email}?subject=${encodeURIComponent(`Completing your enrolment in ${r.course_title}`)}`}
            className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#F9E076] px-2 py-1 text-xs font-black"
          >
            <Mail size={12} /> Follow up
          </a>
        ) : r.status === 'active' ? (
          <button
            type="button"
            onClick={() => onRevoke(r)}
            disabled={revoking}
            className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#F26B4D] px-2 py-1 text-xs font-black text-white disabled:opacity-50"
          >
            {revoking ? <Loader size={12} className="animate-spin" /> : <ShieldOff size={12} />}
            {revoking ? 'Revoking…' : 'Revoke access'}
          </button>
        ) : (r.status === 'inactive' || r.status === 'revoked') ? (
          <button
            type="button"
            onClick={() => onGrant(r)}
            disabled={revoking}
            className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#18794E] px-2 py-1 text-xs font-black text-white disabled:opacity-50"
          >
            {revoking ? <Loader size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
            {revoking ? 'Granting…' : 'Grant access again'}
          </button>
        ) : (
          <span className="text-xs font-bold text-gray-500">—</span>
        )}
      </td>
    </tr>
  );
}

function StudentCard({ r, view, onRevoke, onGrant, revoking, checked, onToggle }) {
  const { lapsed, accessLabel, lastLogin, lastLoginWarning, payment, attempts, attemptOnly } =
    useRowState(r);

  return (
    <div className={`border-2 border-black rounded-xl p-3 shadow-[2px_2px_0px_0px_#111] ${checked ? 'bg-[#FFF9E0]' : 'bg-white'}`}>
      <div className="flex items-start justify-between gap-2">
        {!attemptOnly && (
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 shrink-0 accent-black"
            checked={checked}
            onChange={onToggle}
            aria-label={`Select ${r.student_name} — ${r.course_title}`}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="font-bold text-sm truncate">{r.student_name}</div>
          <div className="text-xs text-gray-500 break-all">{r.student_email}</div>
        </div>
        <span
          className={`shrink-0 px-2 py-0.5 rounded-full border-2 border-black text-[10px] font-bold ${
            lastLoginWarning ? 'bg-[#F26B4D] text-white' : 'bg-[#A7E2D1]'
          }`}
          title={fullDate(r.last_login)}
        >
          {lastLogin}
        </span>
      </div>

      <div className="mt-2 text-xs font-medium">
        <span className="font-bold">{r.course_title}</span>
        {r.parent_course_title && <span className="text-gray-500"> · in {r.parent_course_title}</span>}
      </div>

      {/* The card shows whichever story the current view is about, so the two
          halves of the UI never disagree about what is being looked at. */}
      {view === 'students' ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
          <span title={fullDate(r.enrolled_at)}>Enrolled {enrolledAt(r.enrolled_at)}</span>
          <EnrolledVia r={r} inline />
          <span className={lapsed || r.status !== 'active' ? 'text-[#E63946] font-bold' : ''}>Access: {accessLabel}</span>
        </div>
      ) : (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={`inline-block rounded-full border border-black/15 px-2 py-0.5 text-[11px] font-black ${PAY_TONE[payment.tone]}`}>
            {payment.label}
          </span>
          {Number(r.paid_amount ?? 0) > 0 && (
            <span className="text-[11px] font-black tabular-nums">
              ₹{Number(r.paid_amount).toLocaleString('en-IN')}
            </span>
          )}
          {attempts > 1 && <span className="text-[11px] font-bold text-gray-500">{attempts} attempts</span>}
          {r.last_attempt_at && (
            <span className="text-[11px] text-gray-500" title={fullDate(r.last_attempt_at)}>
              last tried {ago(r.last_attempt_at)}
            </span>
          )}
        </div>
      )}

      {attemptOnly && (
        <a
          href={`mailto:${r.student_email}?subject=${encodeURIComponent(`Completing your enrolment in ${r.course_title}`)}`}
          className="mt-3 inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#F9E076] px-3 py-2 text-xs font-black"
        >
          <Mail size={12} /> Follow up
        </a>
      )}
      {!attemptOnly && r.status === 'active' && (
        <button
          type="button"
          onClick={() => onRevoke(r)}
          disabled={revoking}
          className="mt-3 inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#F26B4D] px-3 py-2 text-xs font-black text-white disabled:opacity-50"
        >
          {revoking ? <Loader size={12} className="animate-spin" /> : <ShieldOff size={12} />}
          {revoking ? 'Revoking…' : 'Revoke access'}
        </button>
      )}
      {(r.status === 'inactive' || r.status === 'revoked') && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p className="text-xs font-black text-red-600">Access revoked / inactive</p>
          <button
            type="button"
            onClick={() => onGrant(r)}
            disabled={revoking}
            className="inline-flex items-center gap-1 rounded-lg border-2 border-black bg-[#18794E] px-3 py-2 text-xs font-black text-white disabled:opacity-50"
          >
            {revoking ? <Loader size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
            {revoking ? 'Granting…' : 'Grant access again'}
          </button>
        </div>
      )}
    </div>
  );
}

/** The "how" of an enrolment: a pill, and who granted it when an admin did. */
function EnrolledVia({ r, inline = false }) {
  const v = via(r);
  const by = (r.enrolled_via === 'cash' || r.enrolled_via === 'complimentary') && r.granted_by_name
    ? `by ${r.granted_by_name}`
    : null;
  return (
    <span className={`${inline ? 'inline-flex' : 'mt-0.5 flex'} items-center gap-1.5`} title={r.enrollment_note || undefined}>
      <span className={`inline-block rounded-full border border-black/15 px-2 py-0.5 text-[11px] font-black ${PAY_TONE[v.tone]}`}>
        {v.label}
      </span>
      {by && <span className="text-[11px] font-medium text-gray-500">{by}</span>}
    </span>
  );
}

/**
 * Admin only: Access management.
 *
 * The Students tab lists enrolments, so a person who signed up but never paid
 * is not in it. Here an admin types any email, sees whose account it is and
 * what they already have, and gives them a course — paid in cash at the
 * office, or free.
 */
function AccessManager({ courses, onGranted }) {
  const [email, setEmail] = useState('');
  const [looking, setLooking] = useState(false);
  const [lookupError, setLookupError] = useState('');
  const [found, setFound] = useState(null); // { user, enrollments }

  const [courseId, setCourseId] = useState('');
  const [method, setMethod] = useState('cash');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [granted, setGranted] = useState('');

  const label = 'font-bold text-sm ml-1 mb-1 block';
  // Inputs as the search box on the Students tab is written; selects as its course filter.
  const field = 'w-full px-3 py-2 rounded-xl border-2 border-black font-medium text-sm bg-white focus:outline-none focus:shadow-[3px_3px_0px_0px_#F26B4D]';
  const pick = 'w-full px-3 py-2 rounded-xl border-2 border-black font-bold text-sm bg-white';
  const alertBox = 'rounded-lg border-2 border-red-500 bg-red-50 p-2 text-sm font-bold text-red-700';

  // Only the latest lookup may write: an older one landing late would put
  // another person's account under the email now in the field.
  const lookupSeq = useRef(0);

  /**
   * `refresh` is the reload after a grant: if it fails, keep the account on
   * screen with the success message — the grant itself went through.
   */
  const lookup = async (address, { refresh = false } = {}) => {
    const seq = ++lookupSeq.current;
    if (!refresh) {
      setLooking(true);
      setLookupError('');
    }
    try {
      const res = await fetchAPI('/analytics/users/lookup', {
        method: 'POST',
        body: JSON.stringify({ email: address }),
      });
      if (seq === lookupSeq.current) setFound({ user: res.user, enrollments: res.enrollments || [] });
    } catch (err) {
      if (seq === lookupSeq.current && !refresh) {
        setFound(null);
        setLookupError(err.message || 'Could not look up that account. Please try again.');
      }
    } finally {
      if (seq === lookupSeq.current && !refresh) setLooking(false);
    }
  };

  /*
   * Typing another address puts the shown account away: "Give access" sends
   * the account on screen, and it must never be someone other than the email
   * in the box.
   */
  const changeEmail = (value) => {
    setEmail(value);
    if (found) {
      lookupSeq.current += 1; // drop any lookup still in flight
      setFound(null);
      setGranted('');
      setGrantError('');
      setLooking(false);
    }
  };

  const search = (e) => {
    e.preventDefault();
    setGranted('');
    setGrantError('');
    setCourseId('');
    lookup(email.trim());
  };

  const u = found?.user;
  const isStudent = u?.role === 'student';
  const hasAccess = new Set((found?.enrollments || []).filter((x) => x.active).map((x) => String(x.course_id)));
  const course = courses.find((c) => String(c.id) === courseId);

  const grant = async (e) => {
    e.preventDefault();
    setBusy(true);
    setGrantError('');
    setGranted('');
    try {
      const res = await fetchAPI('/analytics/enrollments/grant-by-email', {
        method: 'POST',
        body: JSON.stringify({
          email: u.email,
          courseId,
          method,
          amount: method === 'cash' && amount !== '' ? Number(amount) : undefined,
          note: note.trim() || undefined,
        }),
      });
      const message = res.message || 'Access granted.';
      setGranted(message);
      setCourseId('');
      setAmount('');
      setNote('');
      onGranted(message);
      lookup(u.email, { refresh: true }); // show the new course in their list
    } catch (err) {
      setGrantError(err.message || 'Could not grant access. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 1. Find the account */}
      <form onSubmit={search} className="rounded-xl border-2 border-black bg-[#FFF9E0] p-3 md:p-4 flex flex-col gap-3">
        <p className="text-xs font-bold text-gray-600">
          Give a course to anyone with an account — including students who signed up but have not paid.
        </p>
        <div>
          <label htmlFor="access-email" className={label}>Student email</label>
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Mail size={15} strokeWidth={3} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                id="access-email"
                type="email"
                required
                value={email}
                onChange={(e) => changeEmail(e.target.value)}
                placeholder="student@example.com"
                className={`${field} pl-9 min-h-11`}
              />
            </div>
            <Button type="submit" variant="primary" className="py-2 text-base" disabled={looking}>
              {looking ? <Loader size={16} className="animate-spin" /> : <Search size={16} />}
              {looking ? 'Finding…' : 'Find student'}
            </Button>
          </div>
        </div>
        {lookupError && <p role="alert" className={alertBox}>{lookupError}</p>}
      </form>

      {u && (
        <>
          {/* 2. Whose account it is, and what they already have */}
          <div className="rounded-xl border-2 border-black p-3 md:p-4">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 className="font-black text-base">{u.name || 'No name given'}</h3>
              <span className="rounded-full border border-black/15 bg-gray-100 px-2 py-0.5 text-[11px] font-black text-gray-600 capitalize">
                {u.role}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
              {[
                ['Email', u.email],
                ['Mobile', u.phone],
                ['Class', [u.class_level, u.board].filter(Boolean).join(' · ')],
                ['School', u.school],
                ['Joined', u.created_at ? enrolledAt(u.created_at) : null],
                ['Last signed in', u.last_login ? `${enrolledAt(u.last_login)} (${ago(u.last_login)})` : 'Never'],
              ].map(([k, v]) => (
                <div key={k} className="flex gap-2 min-w-0">
                  <dt className="font-bold text-gray-500 shrink-0">{k}</dt>
                  <dd className="font-medium break-words min-w-0">{v || '—'}</dd>
                </div>
              ))}
            </dl>

            <h4 className="mt-4 mb-2 font-bold text-sm">Courses</h4>
            {found.enrollments.length === 0 ? (
              <p className="text-sm font-medium text-gray-500">Not enrolled in any course yet.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {found.enrollments.map((x) => (
                  <li key={x.course_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    <span className="font-bold">
                      {x.parent_title ? `${x.title} · in ${x.parent_title}` : x.title}
                    </span>
                    <EnrolledVia r={x} inline />
                    <span className={`text-xs font-bold ${x.active ? 'text-[#18794E]' : 'text-gray-500'}`}>
                      {/* Worded as the Students tab's Access column. */}
                      {x.active
                        ? (x.expires_at ? `Until ${new Date(x.expires_at).toLocaleDateString()}` : 'Lifetime')
                        : (x.status === 'active' ? 'Expired' : 'Access revoked / inactive')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 3. Give a course */}
          {!isStudent ? (
            <p role="alert" className={alertBox}>
              This is a {u.role} account, not a student. Only student accounts can be given a course.
            </p>
          ) : (
            <form onSubmit={grant} className="rounded-xl border-2 border-black bg-[#FFF9E0] p-3 md:p-4 flex flex-col gap-3">
              <h4 className="font-bold text-sm">Give {u.name || 'this student'} a course</h4>

              {grantError && <p role="alert" className={alertBox}>{grantError}</p>}
              {granted && (
                <p role="status" className="rounded-lg border-2 border-black bg-[#A7E2D1] p-2 text-sm font-bold text-black">
                  {granted}
                </p>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="md:col-span-2">
                  <label htmlFor="access-course" className={label}>Course</label>
                  <select
                    id="access-course"
                    required
                    value={courseId}
                    onChange={(e) => setCourseId(e.target.value)}
                    className={pick}
                  >
                    <option value="">Choose a course</option>
                    {courses.map((c) => {
                      const has = hasAccess.has(String(c.id));
                      return (
                        <option key={c.id} value={c.id} disabled={has}>
                          {c.parent_title ? `${c.title} · in ${c.parent_title}` : c.title}
                          {has ? ' — already has access' : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <div>
                  <label htmlFor="access-method" className={label}>Payment</label>
                  <select
                    id="access-method"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                    className={pick}
                  >
                    <option value="cash">Paid in cash</option>
                    <option value="complimentary">Free — no payment</option>
                  </select>
                </div>
                {method === 'cash' && (
                  <div>
                    <label htmlFor="access-amount" className={label}>Amount received (₹)</label>
                    <input
                      id="access-amount"
                      type="number"
                      min="0"
                      step="0.01"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      placeholder={course ? `${Number(course.price) || 0} — the course price` : 'Defaults to the course price'}
                      className={field}
                    />
                  </div>
                )}
                <div className="md:col-span-2">
                  <label htmlFor="access-note" className={label}>Note (optional)</label>
                  <input
                    id="access-note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={500}
                    placeholder="Receipt number, who collected it…"
                    className={field}
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <Button type="submit" variant="primary" className="py-2 text-base" disabled={busy}>
                  {busy ? <Loader size={16} className="animate-spin" /> : <UserPlus size={16} />}
                  {busy ? 'Giving access…' : 'Give access'}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}
