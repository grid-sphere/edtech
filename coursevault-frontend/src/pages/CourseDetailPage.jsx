import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { Play, Plus, Edit, Trash2, Users, ChevronUp, ChevronDown, Pencil } from 'lucide-react';
import Badge from '../components/ui/Badge.jsx';
import CourseAccordion from '../components/course/CourseAccordion.jsx';
import CourseCard from '../components/course/CourseCard.jsx';
import MediaViewerModal from '../components/course/MediaViewerModal.jsx';
import CourseModal from '../components/educator/CourseModal.jsx';
import ModuleModal from '../components/educator/ModuleModal.jsx';
import ContentModal from '../components/educator/ContentModal.jsx';
import EnrollmentsModal from '../components/educator/EnrollmentsModal.jsx';
import AnnouncementModal from '../components/educator/AnnouncementModal.jsx';
import CircularProgress from '../components/ui/CircularProgress.jsx';
import { fetchAPI } from '../services/api.js';
import { getBgColor } from '../utils/format.js';
import { categoryLabel } from '../constants/courseCategories.js';
import { useCategories } from '../hooks/useCategories.js';
import { useAuth } from '../context/AuthContext.jsx';
import { isStaff } from '../utils/roles.js';

const loadRazorpayScript = () => {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
};

export default function CourseDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  /*
   * Called up here, above the loading and not-found early returns, because a
   * hook after a conditional return runs on some renders and not others.
   *
   * It is needed because the badge was printing course.category raw — the
   * screenshot shows "hp_board" where every other surface in the app says
   * "HP Board". categoryLabel can only resolve a custom tag against the fetched
   * list; with the built-ins alone it falls back to the slug.
   */
  const { categories } = useCategories();

  const [course, setCourse] = useState(null);
  const [modules, setModules] = useState([]);
  const [moduleGroups, setModuleGroups] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [searchParams, setSearchParams] = useSearchParams();
  /*
   * Set once from `?payment=` and then cleared from the URL.
   *
   * PayU returns the student here with the outcome in the query string. If it
   * stayed there, a refresh — or a bookmark — would re-announce a payment that
   * happened days ago.
   */
  const [paymentNotice, setPaymentNotice] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isEnrolling, setIsEnrolling] = useState(false);
  const [isEnrolled, setIsEnrolled] = useState(false);
  const [expandedModules, setExpandedModules] = useState([]);
  const [activeContent, setActiveContent] = useState(null);

  // 🌟 PROGRESS TRACKING
  const [completedContentIds, setCompletedContentIds] = useState(new Set());
  const [courseProgress, setCourseProgress] = useState(0);
  const [accessExpiresAt, setAccessExpiresAt] = useState(null);
  // Which course the access belongs to — often the parent class, not this page.
  const [accessCourseId, setAccessCourseId] = useState(null);

  const isCreator = isStaff(user) && (course?.isCreator || user?.id === course?.educator_id);
  const canAccessContent = isCreator || isEnrolled;

  // Educator States
  const [isCourseModalOpen, setIsCourseModalOpen] = useState(false);
  const [isModuleModalOpen, setIsModuleModalOpen] = useState(false);
  const [isContentModalOpen, setIsContentModalOpen] = useState(false);
  const [isEnrollmentsModalOpen, setIsEnrollmentsModalOpen] = useState(false);
  const [isAnnounceOpen, setIsAnnounceOpen] = useState(false);

  const [activeModuleId, setActiveModuleId] = useState(null);
  const [activeFolderId, setActiveFolderId] = useState(null);
  const [editingModule, setEditingModule] = useState(null);
  // The group a new module starts in, when added from a group's own header.
  const [newModuleGroupId, setNewModuleGroupId] = useState(null);
  const [movingGroup, setMovingGroup] = useState(false);
  const [contentModalTab, setContentModalTab] = useState('pdf');

  /**
   * @param {{silent?: boolean}} [options]
   *   silent skips the full-page loading state. Reordering needs the fresh
   *   data (otherwise the new order is lost the moment the optimistic list is
   *   dropped) but must not blank the page behind a spinner on every click,
   *   which looked exactly like the page reloading.
   */
  useEffect(() => {
    const outcome = searchParams.get('payment');
    if (!outcome) return;
    setPaymentNotice(
      outcome === 'success' ? 'success' : outcome === 'pending' ? 'pending' : 'failed'
    );
    const next = new URLSearchParams(searchParams);
    next.delete('payment');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const loadCourseData = async ({ silent = false } = {}) => {
    if (!silent) setIsLoading(true);
    try {
      const data = await fetchAPI(`/courses/${id}`);
      setCourse(data.course);
      setModules(data.modules || []);
      setModuleGroups(data.moduleGroups || []);
      setSubjects(data.subjects || []);

      // Modules start collapsed. Auto-opening the first one pushed the rest of
      // the curriculum off the screen before the student had seen what the
      // course contained — worst on a phone, where one open module can fill
      // the whole viewport.

      const enrolled = isStaff(user) ? true : !!data.course.isEnrolled;
      setIsEnrolled(enrolled);

      // 🌟 FIX: same stale-gate issue as onContentClick — always attempt to
      // load progress and let the backend's own checks decide what comes back.
      loadProgress(data.course);

    } catch (err) {
      console.error(err);
    } finally {
      if (!silent) setIsLoading(false);
    }
  };

  /**
   * Record that a piece of content was genuinely finished.
   *
   * Called by the viewer — on a video's `ended`, or when the last page of a PDF
   * scrolls into view — never on open. Idempotent on the server (completion is
   * sticky: once true it stays true), so re-watching costs nothing.
   *
   * The tick appears immediately rather than after the round trip, because the
   * student has just finished and a checkbox that lags by a second reads as
   * broken. If the save fails it is taken back — showing progress that was
   * never stored is worse than showing none.
   */
  const markContentComplete = (contentId) => {
    if (!contentId || !course?.id) return;
    // Already ticked: nothing to do, and no pointless request.
    if (completedContentIds.has(contentId)) return;

    setCompletedContentIds((prev) => new Set(prev).add(contentId));

    fetchAPI('/video/progress', {
      method: 'POST',
      body: JSON.stringify({ contentId, courseId: course.id, completed: true }),
    })
      .then(() => loadProgress(course.id)) // resync the overall % from the server
      .catch((err) => {
        console.error('[progress] could not record completion for', contentId, err);
        setCompletedContentIds((prev) => {
          const next = new Set(prev);
          next.delete(contentId);
          return next;
        });
      });
  };

  // 🌟 PROGRESS TRACKING: bulk-fetch completed content ids + reuse the
  // enrollments endpoint's already-computed percentage for the header bar.
  const loadProgress = async (courseRecord) => {
    const courseId = courseRecord?.id || courseRecord;
    try {
      const [progressData, enrollmentsData] = await Promise.all([
        fetchAPI(`/video/progress/course/${courseId}`),
        fetchAPI('/enrollments')
      ]);

      setCompletedContentIds(new Set(progressData.completedContentIds || []));

      const all = enrollmentsData.enrollments || [];

      /*
       * Fall back to the parent class's enrolment.
       *
       * Students buy a class and study its subjects, so on a subject page there
       * is no enrolment row for this course id — the access (and its expiry)
       * belongs to the parent. Looking only at this id would show no countdown
       * on exactly the pages where students spend their time.
       */
      const mine =
        all.find((e) => e.course_id === courseId) ||
        (courseRecord?.parent_course_id
          ? all.find((e) => e.course_id === courseRecord.parent_course_id)
          : null);

      setCourseProgress(mine ? mine.progress : 0);
      setAccessExpiresAt(mine?.expires_at || null);
      setAccessCourseId(mine?.course_id || null);
    } catch (err) {
      console.error('Failed to load progress', err);
    }
  };

  useEffect(() => { loadCourseData(); }, [id]);

  /*
   * A payment can succeed without PayU's redirect ever reaching us — the tab
   * was closed, the phone lost signal, or the bank answered "pending" first.
   * While a student is not enrolled, ask the server to check their unsettled
   * orders with PayU, and keep asking for a few minutes if one is pending.
   * Access then appears here on its own, instead of the student paying twice.
   */
  const paymentNoticeRef = useRef(paymentNotice);
  useEffect(() => { paymentNoticeRef.current = paymentNotice; }, [paymentNotice]);
  useEffect(() => {
    if (!course || course.id !== id || !user || isStaff(user) || isEnrolled) return;

    let cancelled = false;
    let timer;
    let tries = 0;
    const check = async () => {
      try {
        const notice = paymentNoticeRef.current;
        const r = await fetchAPI('/payments/payu/reconcile', {
          method: 'POST',
          body: JSON.stringify({
            courseId: id,
            includeFailed: notice === 'failed' || notice === 'pending',
          }),
        });
        if (cancelled) return;
        if (r.enrolled) {
          setPaymentNotice('success');
          loadCourseData({ silent: true });
        } else if (r.pending) {
          setPaymentNotice('pending');
          if (++tries < 10) timer = setTimeout(check, 30000);
        }
      } catch {
        // Payments not configured, or offline: nothing to settle from here.
      }
    };
    check();
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [course?.id, id, user?.id, isEnrolled]);

  if (isLoading) return <div className="text-center font-bold py-20 text-gray-400">Loading...</div>;
  if (!course) return <div className="text-center font-bold py-20 text-red-500">Course not found.</div>;

  const isPublished = course.status === 'published';

  const handleTogglePublish = async () => {
    try {
      const newStatusStr = isPublished ? 'draft' : 'published';
      setCourse({ ...course, status: newStatusStr });

      await fetchAPI(`/courses/${course.id}/publish`, {
        method: 'PUT',
        body: JSON.stringify({ is_published: !isPublished })
      });

    } catch (err) {
      console.error("Failed to toggle publish status", err);
      setCourse({ ...course, status: isPublished ? 'published' : 'draft' });
      alert("Failed to update course status.");
    }
  };

  /**
   * @param {string} [targetCourseId]
   *   The course to buy. Defaults to this page's course, but renewing passes
   *   the course the *enrolment* belongs to — students buy a class and study
   *   its subjects, so on a subject page the lapsed enrolment is the parent's.
   *   Without this, Renew silently bought a different course and left the
   *   expired one untouched, so access never came back.
   */
  const handleEnroll = async (targetCourseId) => {
    const buyCourseId =
      typeof targetCourseId === 'string' ? targetCourseId : course.id;

    setIsEnrolling(true);
    try {
      const orderData = await fetchAPI('/payments/create-order', {
        method: 'POST',
        body: JSON.stringify({ courseId: buyCourseId })
      });

      if (orderData.isFree) {
        alert("Success! You have been enrolled in this free course.");
        setIsEnrolled(true);
        loadCourseData();
        setIsEnrolling(false);
        return;
      }

      /*
       * PayU is a redirect, not a modal.
       *
       * There is no SDK and nothing to await: the server hands back a signed
       * set of fields, the browser posts them to PayU, and PayU brings the
       * student back to this page afterwards. The form is built and submitted
       * rather than fetched because a fetch would follow the redirect itself
       * and leave the student staring at this page while the payment happened
       * invisibly in the background.
       */
      if (orderData.provider === 'payu') {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = orderData.action;
        // Nothing about the payment lives in this DOM node beyond the moment
        // of submission, but hidden inputs are how PayU expects to receive it.
        Object.entries(orderData.fields).forEach(([name, value]) => {
          const input = document.createElement('input');
          input.type = 'hidden';
          input.name = name;
          input.value = value ?? '';
          form.appendChild(input);
        });
        document.body.appendChild(form);
        form.submit();
        // Deliberately no setIsEnrolling(false): the page is navigating away,
        // and re-enabling the button would let a second tap fire mid-redirect.
        return;
      }

      const res = await loadRazorpayScript();
      if (!res) throw new Error("Razorpay SDK failed to load. Are you online?");

      const options = {
        key: orderData.keyId,
        amount: Math.round(orderData.amount * 100),
        currency: orderData.currency,
        name: "Shardavidyapeeth",
        description: `Enrollment: ${orderData.courseTitle}`,
        order_id: orderData.orderId,
        handler: async function (response) {
          try {
            const verifyRes = await fetchAPI('/payments/verify', {
              method: 'POST',
              body: JSON.stringify({
                orderId: response.razorpay_order_id,
                paymentId: response.razorpay_payment_id,
                signature: response.razorpay_signature,
                courseId: buyCourseId
              })
            });

            if (verifyRes.success) {
              alert("Enrollment Successful! Welcome to the course.");
              setIsEnrolled(true);
              loadCourseData();
            }
          } catch (verifyErr) {
            alert(verifyErr.message || "Payment verification failed");
          }
        },
        prefill: {
          name: user?.name || "Student",
          email: user?.email || "student@coursevault.com",
        },
        theme: { color: "#F26B4D" }
      };

      const paymentObject = new window.Razorpay(options);
      paymentObject.open();

    } catch (err) {
      alert(err.message || "Enrollment initialization failed");
    } finally {
      setIsEnrolling(false);
    }
  };

  const handleDeleteCourse = async () => {
    if (!window.confirm('⚠️ Are you sure? This will delete all modules and content.')) return;
    try {
      await fetchAPI(`/courses/${course.id}`, { method: 'DELETE' });
      // Home, not Explore: that tab is hidden for students now. Only an
      // educator can reach this delete, so the second branch is a safety net
      // rather than a path anyone walks.
      navigate(isStaff(user) ? '/dashboard' : '/home');
    } catch (err) {
      alert(err.message || 'Delete failed');
    }
  };

  const handleDeleteModule = async (moduleId) => {
    if (!window.confirm('⚠️ Delete this module?')) return;
    try {
      await fetchAPI(`/modules/${moduleId}`, { method: 'DELETE' });
      loadCourseData();
    } catch (err) {
      alert(err.message || 'Delete failed');
    }
  };

  /* --------------------------------------------------------- module groups */

  const groupsOn = !!course.module_groups_enabled;

  const openAddModule = (groupId = null) => {
    setEditingModule(null);
    setNewModuleGroupId(groupId);
    setIsModuleModalOpen(true);
  };

  const handleToggleGroups = async (enabled) => {
    setCourse((c) => ({ ...c, module_groups_enabled: enabled }));
    try {
      await fetchAPI('/modules/groups/enabled', {
        method: 'PUT',
        body: JSON.stringify({ courseId: course.id, enabled }),
      });
    } catch (err) {
      setCourse((c) => ({ ...c, module_groups_enabled: !enabled }));
      alert(err.message || 'Could not change module grouping');
    }
  };

  const handleAddGroup = async (title) => {
    await fetchAPI('/modules/groups', {
      method: 'POST',
      body: JSON.stringify({ courseId: course.id, title }),
    });
    await loadCourseData({ silent: true });
  };

  const handleRenameGroup = async (groupId, title) => {
    await fetchAPI(`/modules/groups/${groupId}`, {
      method: 'PUT',
      body: JSON.stringify({ title }),
    });
    setModuleGroups((gs) => gs.map((g) => (g.id === groupId ? { ...g, title } : g)));
  };

  const handleDeleteGroup = async (group) => {
    if (!window.confirm(`Delete the group "${group.title}"? Its modules are kept, without a group.`)) return;
    try {
      await fetchAPI(`/modules/groups/${group.id}`, { method: 'DELETE' });
      loadCourseData({ silent: true });
    } catch (err) {
      alert(err.message || 'Delete failed');
    }
  };

  const handleMoveGroup = async (index, step) => {
    // One move at a time: two overlapping saves could land in either order.
    if (movingGroup) return;
    const next = [...moduleGroups];
    const target = index + step;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setModuleGroups(next);
    setMovingGroup(true);
    try {
      await fetchAPI('/modules/groups/reorder', {
        method: 'PUT',
        body: JSON.stringify({ courseId: course.id, orderedIds: next.map((g) => g.id) }),
      });
    } catch (err) {
      alert(err.message || 'Could not save the new order');
      loadCourseData({ silent: true });
    } finally {
      setMovingGroup(false);
    }
  };

  /*
   * What the curriculum shows, in order: one section per group, then the
   * modules in no group. With grouping off it is one section with no heading,
   * exactly the flat list this page always had.
   *
   * Students never see an empty group; the teacher does, so it can be filled.
   */
  const curriculumSections = (() => {
    if (!groupsOn) return [{ group: null, modules }];
    const known = new Set(moduleGroups.map((g) => g.id));
    const sections = moduleGroups.map((g) => ({
      group: g,
      modules: modules.filter((m) => m.group_id === g.id),
    }));
    sections.push({ group: null, modules: modules.filter((m) => !known.has(m.group_id)) });
    return sections.filter((s) => s.modules.length > 0 || (isCreator && s.group));
  })();
  const hasGroupHeadings = groupsOn && curriculumSections.some((s) => s.group);

  /*
   * Remaining access, as one short line for the card.
   *
   * This was a separate full-width banner between the header and the
   * curriculum. It said the same thing it says now, but it cost a whole block
   * of vertical space to say it, and with the progress bar below it the student
   * scrolled past two strips of chrome before reaching module 1.
   *
   * Deliberately not gated on isEnrolled. Once access lapses the server
   * correctly reports isEnrolled as false, so gating on it would hide the
   * message at the exact moment it matters — the student would find the enrol
   * button back with no explanation. accessExpiresAt still arrives because the
   * enrolments list keeps lapsed rows on purpose.
   */
  const access = (() => {
    if (isCreator || !(isEnrolled || accessExpiresAt)) return null;
    if (!accessExpiresAt) return { text: 'Lifetime access', tone: 'bg-white', expired: false };

    const expires = new Date(accessExpiresAt);
    const daysLeft = Math.ceil((expires - new Date()) / 86400000);
    if (daysLeft <= 0) {
      return {
        text: `Access ended ${expires.toLocaleDateString()} — re-enrol to continue, your progress is kept.`,
        tone: 'bg-[#F26B4D] text-white',
        expired: true,
      };
    }
    // Days are the useful unit near the end; months read better far out.
    const remaining = daysLeft > 60
      ? `${Math.round(daysLeft / 30)} months left`
      : `${daysLeft} day${daysLeft === 1 ? '' : 's'} left`;
    return {
      text: `${remaining} — access until ${expires.toLocaleDateString()}.`,
      tone: daysLeft <= 14 ? 'bg-[#F9E076]' : 'bg-white',
      expired: false,
    };
  })();

  // The ring replaces the old horizontal bar in the curriculum header.
  const showProgress = isEnrolled && !isCreator;

  return (
    <div className="max-w-5xl mx-auto pb-20">
      {/* ---------------------------------------------------------- one card

          Back arrow, title, board badge, actions, remaining access and the
          progress ring, in a single block.

          These were four stacked things: a floating back button, a large
          header card, a full-width access banner, and a progress bar living in
          the Curriculum heading. Each was reasonable alone; together they cost
          most of a phone screen before the first module, and the reader had to
          scroll to learn the course had any content at all.

          Spacing follows the home screen — gap-2 between cards, mb-2 under a
          heading — rather than the mb-8/md:mb-12 rhythm this page used, which
          was built for a desktop hero and never revisited for a phone.        */}
      <div className={`relative mb-3 ${getBgColor(course.id)} border-2 border-black rounded-2xl p-3 md:p-4 shadow-[3px_3px_0px_0px_#111]`}>
        <div className="flex items-start gap-2.5">
          <button
            onClick={() => navigate(-1)}
            aria-label="Back"
            className="shrink-0 w-8 h-8 md:w-9 md:h-9 flex items-center justify-center bg-white border-2 border-black rounded-full font-bold shadow-[2px_2px_0px_0px_#111] hover:bg-[#F9E076] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition-all"
          >
            <span className="text-base leading-none">←</span>
          </button>

          <div className="min-w-0 flex-1">
            <h1 className="text-base md:text-2xl font-black leading-tight break-words">{course.title}</h1>
            <div className="flex flex-wrap items-center gap-1.5 mt-1">
              {/* Resolved against the fetched list, so a custom tag reads
                  "HP Board" rather than the stored slug "hp_board". */}
              <Badge colorClass="bg-white">{categoryLabel(course.category, categories) || 'General'}</Badge>
              {isCreator && <Badge colorClass="bg-[#F9E076]">Creator View</Badge>}
              {/* Destructive, and rare — it does not belong in the row of
                  everyday actions where it was one mis-tap from Students. */}
              {isCreator && (
                <button
                  onClick={handleDeleteCourse}
                  title="Delete course"
                  aria-label="Delete course"
                  className="w-7 h-7 shrink-0 flex items-center justify-center bg-white text-red-500 border-2 border-black rounded-lg shadow-[2px_2px_0px_0px_#111] hover:bg-red-50 active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition-all"
                >
                  <Trash2 size={13} strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </div>

        {course.description?.trim() && (
          <p className="text-[11px] md:text-sm font-bold text-black/70 mt-2 line-clamp-2">
            {course.description}
          </p>
        )}

        <div className="mt-2.5 grid grid-cols-2 gap-2 md:flex md:flex-wrap md:gap-3">
            {isCreator ? (
              <>
                <button
                  onClick={handleTogglePublish}
                  className={`h-11 md:h-12 w-full md:w-auto md:px-5 flex items-center justify-center gap-2 px-3 text-sm md:text-base font-bold border-2 border-black rounded-xl shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all ${isPublished
                    ? "bg-[#A7E2D1] text-black"
                    : "bg-white text-gray-500"
                    }`}
                >
                  <div className={`w-2.5 h-2.5 shrink-0 rounded-full border-2 border-black ${isPublished ? "bg-[#F26B4D]" : "bg-gray-400"}`}></div>
                  {isPublished ? "Published" : "Draft"}
                </button>

                <button
                  onClick={() => setIsCourseModalOpen(true)}
                  className="h-11 md:h-12 w-full md:w-auto md:px-5 flex items-center justify-center gap-2 px-3 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#A7E2D1] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all"
                >
                  Edit
                </button>

                <button
                  onClick={() => openAddModule()}
                  className="h-11 md:h-12 w-full md:w-auto md:px-5 flex items-center justify-center gap-2 px-3 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#F26B4D] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all"
                >
                  Add Module
                </button>

                <button
                  onClick={() => setIsEnrollmentsModalOpen(true)}
                  className="h-11 md:h-12 w-full md:w-auto md:px-5 flex items-center justify-center gap-2 px-3 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#87CEFA] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all"
                >
                  Students
                </button>

                {/* Fifth button in a two-column grid: col-span-2 fills the
                    trailing row instead of leaving a stranded half-width
                    button beside a gap. */}
                <button
                  onClick={() => setIsAnnounceOpen(true)}
                  className="col-span-2 md:col-span-1 h-11 md:h-12 w-full md:w-auto md:px-5 flex items-center justify-center gap-2 px-3 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#F9E076] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all"
                >
                  Announce
                </button>
              </>
            ) : (
              // col-span-2 so the single student action fills the grid row
              // rather than sitting awkwardly in the left-hand cell.
              <button
                onClick={isEnrolled ? () => { } : handleEnroll}
                disabled={isEnrolling}
                className={`col-span-2 md:col-span-1 h-10 md:h-12 w-full md:w-auto md:px-10 flex items-center justify-center px-4 text-sm md:text-base font-bold border-2 border-black rounded-xl md:rounded-full bg-[#A7E2D1] shadow-[3px_3px_0px_0px_#111] transition-all ${
                  isEnrolling
                    ? 'opacity-50 cursor-not-allowed'
                    : 'hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111]'
                }`}
              >
                {isEnrolling ? 'Processing...' : isEnrolled ? 'Continue Learning' : `Enroll - ₹${course.price}`}
              </button>
            )}
          </div>

        {/*
          Access and progress share the last row.

          The ring sits here rather than in the Curriculum heading, where a
          horizontal bar competed with the word "Curriculum" for the same line
          and pushed the heading into its own strip of vertical space.
        */}
        {(access || showProgress) && (
          <div className="flex items-center gap-2.5 mt-2.5">
            {access && (
              <div className={`flex-1 min-w-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-2 border-black rounded-xl font-bold ${access.tone}`}>
                <span className="text-[11px] md:text-sm">{access.text}</span>
                {access.expired && (
                  <button
                    onClick={() => handleEnroll(accessCourseId || course.id)}
                    disabled={isEnrolling}
                    className="shrink-0 h-7 px-2.5 bg-white text-black border-2 border-black rounded-lg text-[11px] font-bold hover:bg-[#F9E076] transition-colors disabled:opacity-60"
                  >
                    {isEnrolling ? '...' : 'Renew'}
                  </button>
                )}
              </div>
            )}
            {/*
              Round, per the sketch. CircularProgress already draws the ring and
              the number, so this is the existing component rather than a second
              implementation of the same thing.
            */}
            {showProgress && (
              <div className="shrink-0 ml-auto">
                <CircularProgress size="small" percentage={courseProgress} color="#F26B4D" />
              </div>
            )}
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------ subjects

          A class holds no material of its own — it holds subjects, and the
          material is in those. So this is the whole page for a class, and the
          curriculum below it renders nothing.

          Before this existed, tapping a class landed on an empty "Curriculum"
          heading with nothing under it, from home, My Learning and every
          notification alike. The class looked broken rather than full.       */}
      {/*
        The outcome of a payment the student was redirected away for.

        Stated on the page rather than in an alert(): they have just come back
        from another site and the first thing they need is confirmation that
        their money did something. "Pending" means PayU or the bank has not
        answered yet; a failure never promises the student was not charged,
        because a lost redirect can look exactly like one.
      */}
      {paymentNotice && (
        <div
          role="status"
          className={`mb-3 p-3 border-2 border-black rounded-xl font-bold text-xs md:text-sm shadow-[3px_3px_0px_0px_#111] ${
            paymentNotice === 'success'
              ? 'bg-[#A7E2D1]'
              : paymentNotice === 'pending'
                ? 'bg-amber-50 text-amber-900'
                : 'bg-red-100 text-red-800'
          }`}
        >
          {paymentNotice === 'success'
            ? 'Payment received — you now have access to this course.'
            : paymentNotice === 'pending'
              ? 'We are confirming your payment with the bank. Access will appear here on its own within a few minutes — please do not pay again.'
              : 'That payment did not go through. If money was deducted, it will be confirmed here within a few minutes, or returned by your bank.'}
        </div>
      )}

      {subjects.length > 0 && (
        <div className="mb-4">
          <div className="flex items-baseline justify-between gap-3 mb-2">
            <h2 className="text-lg md:text-2xl font-black shrink-0">Subjects</h2>
            <span className="text-xs font-bold uppercase tracking-widest text-gray-500">
              {subjects.length} in this class
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 md:gap-4 items-start">
            {subjects.map((s, i) => (
              <CourseCard
                key={s.id}
                course={s}
                index={i}
                isMyLearning={false}
                /*
                 * Straight to the subject's own page, which is where its
                 * modules live. The same component the Explore grid uses, so a
                 * subject looks the same wherever a student meets it.
                 */
                onClick={() => navigate(`/course/${s.id}`)}
              />
            ))}
          </div>
        </div>
      )}

      {/*
        Hidden for a class with subjects.

        A class has no modules, so the heading would stand alone above nothing
        — and next to a populated Subjects grid it reads as a section that
        failed to load rather than one that was never meant to have content.
        A subject, and a class that holds material directly, both still show it.
      */}
      {/*
        Just the heading now.

        "Your Progress" and its horizontal bar used to share this row; the bar
        is the ring in the card above, so the heading no longer needs a strip of
        its own. mb-2 matches the home screen, where a heading sits this close
        to the list it introduces.
      */}
      <div className={`mb-2 ${
        subjects.length > 0 && modules.length === 0 ? 'hidden' : ''
      }`}>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 className="text-lg md:text-2xl font-black">Curriculum</h2>
          {isCreator && (
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={groupsOn}
                onChange={(e) => handleToggleGroups(e.target.checked)}
                className="w-5 h-5 border-2 border-black rounded cursor-pointer accent-[#F26B4D]"
              />
              <span className="font-bold text-sm">Group modules</span>
            </label>
          )}
        </div>
        {isCreator && groupsOn && <AddGroupForm onAdd={handleAddGroup} />}
      </div>
      {/* gap-2, as between the class rows on home. gap-6 here was most of a
          module card's height of empty space between every pair. */}
      <div className="flex flex-col gap-2">
        {curriculumSections.map((section, sectionIndex) => {
          // Numbering runs on across groups, so module 4 is still module 4.
          const before = curriculumSections
            .slice(0, sectionIndex)
            .reduce((n, s) => n + s.modules.length, 0);
          const groupIndex = section.group ? moduleGroups.findIndex((g) => g.id === section.group.id) : -1;
          return (
            <section key={section.group?.id || 'ungrouped'} className={`flex flex-col gap-2 ${hasGroupHeadings && sectionIndex > 0 ? 'mt-3' : ''}`}>
              {hasGroupHeadings && (
                <ModuleGroupHeader
                  title={section.group ? section.group.title : 'Other modules'}
                  count={section.modules.length}
                  canManage={isCreator && !!section.group}
                  isFirst={groupIndex === 0 || movingGroup}
                  isLast={groupIndex === moduleGroups.length - 1 || movingGroup}
                  onMove={(step) => handleMoveGroup(groupIndex, step)}
                  onRename={(title) => handleRenameGroup(section.group.id, title)}
                  onAddModule={() => openAddModule(section.group.id)}
                  onDelete={() => handleDeleteGroup(section.group)}
                />
              )}
              {isCreator && section.group && section.modules.length === 0 && (
                <p className="text-xs md:text-sm font-bold text-gray-500 px-1">
                  No modules in this group yet. Add one with the + button, or pick this group when editing a module.
                </p>
              )}
              {section.modules.map((module, indexInSection) => (
                <CourseAccordion
                  key={module.id}
                  module={module}
                  /*
                   * Numbered from zero, and from the position in the list rather than
                   * from module_order.
                   *
                   * module_order leaves gaps when a module is deleted (0, 1, 3),
                   * which would display as "0, 1, 3"; the index always renumbers to
                   * 0, 1, 2 however the underlying rows are arranged.
                   *
                   * The badge renders `moduleNumber ?? '•'`, and nullish coalescing
                   * passes 0 through — with `||` the first module would silently show
                   * a bullet instead of its number.
                   */
                  moduleNumber={before + indexInSection}
                  isOpen={expandedModules.includes(module.id)}
                  onToggle={() => setExpandedModules(prev => prev.includes(module.id) ? prev.filter(m => m !== module.id) : [...prev, module.id])}

                  /*
                   * Opening something is not finishing it.
                   *
                   * This used to POST is_completed:true the instant an item was
                   * tapped, so the whole course marked itself complete as fast as a
                   * student could click down the list — and the progress ring, the
                   * streak and the educator's analytics all measured "files opened",
                   * which is not a thing anybody wanted to know.
                   *
                   * Completion now comes from the viewer, when the video actually
                   * ends or the reader actually reaches the last page of the PDF.
                   */
                  onContentClick={(content) => setActiveContent(content)}

                  completedContentIds={completedContentIds}
                  onProgressRefresh={() => loadProgress(course.id)}
                  isCreator={isCreator}
                  /* Admins may rename any course's chapter tabs (the API allows it
                     via canManage), without taking on the owner's other controls. */
                  canRenameTabs={isCreator || user?.role === 'admin'}
                  onAddContent={(mId, fId) => { setActiveModuleId(mId); setActiveFolderId(fId); setContentModalTab('video'); setIsContentModalOpen(true); }}
                  onAddPDF={(mId, fId) => { setActiveModuleId(mId); setActiveFolderId(fId); setContentModalTab('pdf'); setIsContentModalOpen(true); }}
                  onEditModule={(mod) => { setEditingModule(mod); setIsModuleModalOpen(true); }}
                  onDeleteModule={handleDeleteModule}
                  courseId={course.id}
                  isEnrolled={isEnrolled}
                  onRefreshCurriculum={loadCourseData}
                />
              ))}
            </section>
          );
        })}
      </div>

      <MediaViewerModal
        content={activeContent}
        courseId={course.id}
        isEnrolled={canAccessContent}
        onClose={() => setActiveContent(null)}
        /* Fired when the video ends or the last PDF page is reached — the
           viewer is the only thing that knows whether it was actually read. */
        onCompleted={() => markContentComplete(activeContent?.id)}
      />

      {/* Educator Modals */}
      <CourseModal isOpen={isCourseModalOpen} onClose={() => setIsCourseModalOpen(false)} course={course} onSave={loadCourseData} />
      <ModuleModal
        isOpen={isModuleModalOpen}
        onClose={() => setIsModuleModalOpen(false)}
        courseId={course.id}
        module={editingModule}
        onSave={loadCourseData}
        groups={groupsOn ? moduleGroups : []}
        defaultGroupId={newModuleGroupId}
      />

      <ContentModal
        isOpen={isContentModalOpen}
        onClose={() => setIsContentModalOpen(false)}
        moduleId={activeModuleId}
        folderId={activeFolderId}
        onSave={loadCourseData}
        initialTab={contentModalTab}
      />
      <EnrollmentsModal isOpen={isEnrollmentsModalOpen} onClose={() => setIsEnrollmentsModalOpen(false)} courseId={course.id} courseTitle={course.title} />

      {isAnnounceOpen && (
        <AnnouncementModal
          courseId={course.id}
          courseTitle={course.title}
          onClose={() => setIsAnnounceOpen(false)}
        />
      )}
    </div>
  );
}

const iconButton =
  'w-7 h-7 shrink-0 flex items-center justify-center bg-white border-2 border-black rounded-lg shadow-[2px_2px_0px_0px_#111] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition-all disabled:opacity-40 disabled:pointer-events-none';
const groupInput =
  'flex-1 min-w-0 bg-white border-2 border-black rounded-xl px-3 h-11 md:h-12 font-medium focus:outline-none focus:shadow-[4px_4px_0px_0px_#87CEFA]';

/** The teacher's "new group" row under the Curriculum heading. */
function AddGroupForm({ onAdd }) {
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    const name = title.trim();
    if (!name) return;
    setSaving(true);
    setError('');
    try {
      await onAdd(name);
      setTitle('');
    } catch (err) {
      setError(err.message || 'Could not add the group');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-2">
      <div className="flex gap-2">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="New group, e.g. Organic Chemistry"
          aria-label="New group name"
          maxLength={255}
          // Locked while saving: the box is cleared when the save lands, which
          // would otherwise wipe whatever was typed in the meantime.
          disabled={saving}
          className={`${groupInput} disabled:opacity-60`}
        />
        <button
          type="submit"
          disabled={saving || !title.trim()}
          className="h-11 md:h-12 shrink-0 px-4 md:px-5 flex items-center gap-1.5 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#F26B4D] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:pointer-events-none"
        >
          <Plus size={16} strokeWidth={3} />
          {saving ? 'Adding...' : 'Add group'}
        </button>
      </div>
      {error && <p role="alert" className="mt-1 text-xs font-bold text-red-700">{error}</p>}
    </form>
  );
}

/**
 * A group's heading over its modules. The teacher's controls — move, rename,
 * add a module here, delete — appear only when canManage is set; the
 * "Other modules" heading has none.
 */
function ModuleGroupHeader({ title, count, canManage, isFirst, isLast, onMove, onRename, onAddModule, onDelete }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);

  const startEditing = () => {
    setDraft(title);
    setEditing(true);
  };

  const save = async (e) => {
    e.preventDefault();
    const next = draft.trim();
    if (!next || next === title) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await onRename(next);
      setEditing(false);
    } catch (err) {
      alert(err.message || 'Could not rename this group');
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <form onSubmit={save} className="flex gap-2 px-1">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
          aria-label="Group name"
          maxLength={255}
          className={groupInput}
        />
        <button
          type="submit"
          disabled={saving}
          className="h-11 md:h-12 shrink-0 px-4 md:px-5 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-[#A7E2D1] shadow-[3px_3px_0px_0px_#111] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[1px_1px_0px_0px_#111] transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:pointer-events-none"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="h-11 md:h-12 shrink-0 px-4 md:px-5 text-sm md:text-base font-bold border-2 border-black rounded-xl bg-white hover:bg-gray-100 transition-colors"
        >
          Cancel
        </button>
      </form>
    );
  }

  return (
    <div className="flex items-center gap-2 px-1 pb-1 border-b-2 border-black">
      <h3 className="min-w-0 flex-1 text-base md:text-xl font-black leading-tight break-words">{title}</h3>
      <span className="shrink-0 text-xs font-bold uppercase tracking-widest text-gray-500">
        {count} {count === 1 ? 'module' : 'modules'}
      </span>
      {canManage && (
        <div className="shrink-0 flex items-center gap-1">
          <button type="button" onClick={() => onMove(-1)} disabled={isFirst} title="Move group up" aria-label={`Move ${title} up`} className={`${iconButton} hover:bg-[#F9E076]`}>
            <ChevronUp size={14} strokeWidth={3} />
          </button>
          <button type="button" onClick={() => onMove(1)} disabled={isLast} title="Move group down" aria-label={`Move ${title} down`} className={`${iconButton} hover:bg-[#F9E076]`}>
            <ChevronDown size={14} strokeWidth={3} />
          </button>
          <button type="button" onClick={startEditing} title="Rename group" aria-label={`Rename ${title}`} className={`${iconButton} hover:bg-[#F9E076]`}>
            <Pencil size={13} strokeWidth={2.5} />
          </button>
          <button type="button" onClick={onAddModule} title="Add a module to this group" aria-label={`Add a module to ${title}`} className={`${iconButton} hover:bg-[#F9E076]`}>
            <Plus size={14} strokeWidth={3} />
          </button>
          <button type="button" onClick={onDelete} title="Delete group" aria-label={`Delete ${title}`} className={`${iconButton} text-red-500 hover:bg-red-50`}>
            <Trash2 size={13} strokeWidth={2.5} />
          </button>
        </div>
      )}
    </div>
  );
}
