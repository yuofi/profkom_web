import { createBrowserRouter, createRoutesFromElements, Navigate, Outlet, RouterProvider, Route, useParams } from "react-router-dom";
import { lazy, Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./App.css";
import { UnsavedChangesProvider } from "./components/Workspace/UnsavedChanges";
import { WorkspaceLayout } from "./components/Workspace/WorkspaceLayout";
import { FeedbackProvider } from "./components/Workspace/FeedbackButton";
import { DeniedPage, Loading } from "./components/Workspace/WorkspaceUI";
import { AppErrorPage } from "./components/Workspace/PageErrorBoundary";
import { createsMerits, readsMerits } from "./pages/Workspace/meritAccess";
import { useSession } from "./utils/session";
import { isTaskQueueKey } from "./utils/routes";
import { prepareLoginAddress } from "./utils/loginAddress";
const EventsListPage = lazy(() =>
  import("./pages/Workspace/EventPages").then((m) => ({
    default: m.EventsListPage,
  })));
const EventPage = lazy(() =>
  import("./pages/Workspace/EventPages").then((m) => ({
    default: m.EventPage,
  })));
const EventCreatePage = lazy(() => import("./pages/Workspace/EventPages").then(m => ({ default: m.EventCreatePage })));
const EventEditPage = lazy(() => import("./pages/Workspace/EventPages").then(m => ({ default: m.EventEditPage })));
const SubeventCreatePage = lazy(() => import("./pages/Workspace/EventPages").then(m => ({ default: m.SubeventCreatePage })));
const SubeventEditPage = lazy(() => import("./pages/Workspace/EventPages").then(m => ({ default: m.SubeventEditPage })));
const SubeventPage = lazy(() =>
  import("./pages/Workspace/EventPages").then((m) => ({
    default: m.SubeventPage,
  })));
const TasksListPage = lazy(() =>
  import("./pages/Workspace/TrackerList").then((m) => ({
    default: m.TrackerListPage,
  })));
const TaskQueuesPage = lazy(() => import("./pages/Workspace/TaskQueuePages").then(m => ({ default: m.TaskQueuesPage })));
const TaskQueuePage = lazy(() => import("./pages/Workspace/TaskQueuePages").then(m => ({ default: m.TaskQueuePage })));
const TrackerTaskCreatePage = lazy(() => import("./pages/Workspace/TaskCreateForm").then(m => ({ default: m.TrackerTaskCreatePage })));
const TaskPage = lazy(() =>
  import("./pages/Workspace/TrackerTaskDetail").then((m) => ({ default: m.TrackerTaskPage })));
function TrackerAddressPage() {
  const { id = "" } = useParams();
  return isTaskQueueKey(id) ? <TaskQueuePage /> : <TaskPage />;
}
const UnresolvedPage = lazy(() =>
  import("./pages/Workspace/UnresolvedPage").then((m) => ({
    default: m.UnresolvedPage,
  })));
const DirectoryPage = lazy(() =>
  import("./pages/Workspace/DirectoryPages").then((m) => ({
    default: m.DirectoryPage,
  })));
const FormerContactsPage = lazy(() =>
  import("./pages/Workspace/DirectoryPages").then((m) => ({
    default: m.FormerContactsPage,
  })));
const MaterialsPage = lazy(() =>
  import("./pages/Workspace/MaterialPages").then((m) => ({
    default: m.MaterialsPage,
  })));
const MaterialPage = lazy(() =>
  import("./pages/Workspace/MaterialPages").then((m) => ({
    default: m.MaterialPage,
  })));
const MaterialCreatePage = lazy(() =>
  import("./pages/Workspace/MaterialPages").then((m) => ({
    default: m.MaterialCreatePage,
  })));
const BlocksPage = lazy(() =>
  import("./pages/Workspace/MembershipPages").then((m) => ({
    default: m.BlocksPage,
  })));
const BlockPage = lazy(() =>
  import("./pages/Workspace/MembershipPages").then((m) => ({
    default: m.BlockPage,
  })));
const EventKkrPage = lazy(() => import("./pages/Workspace/EventPages").then(m => ({ default: m.EventKkrPage })));
const BlockKkrPage = lazy(() => import("./pages/Workspace/BlockKkrPage").then(m => ({ default: m.BlockKkrPage })));
const BlockRequestsPage = lazy(() =>
  import("./pages/Workspace/MembershipPages").then((m) => ({
    default: m.BlockRequestsPage,
  })));
const DashboardPage = lazy(() =>
  import("./pages/Workspace/WorkspacePages").then((m) => ({
    default: m.DashboardPage,
  })));
const CalendarPage = lazy(() =>
  import("./pages/Workspace/WorkspacePages").then((m) => ({
    default: m.CalendarPage,
  })));
const NotificationsPage = lazy(() =>
  import("./pages/Workspace/WorkspacePages").then((m) => ({
    default: m.NotificationsPage,
  })));
const SeasonsPage = lazy(() =>
  import("./pages/Workspace/SeasonPages").then((m) => ({
    default: m.SeasonsPage,
  })));
const SeasonCreatePage = lazy(() => import("./pages/Workspace/SeasonPages").then(m => ({ default: m.SeasonCreatePage })));
const SeasonPage = lazy(() =>
  import("./pages/Workspace/SeasonPages").then((m) => ({
    default: m.SeasonPage,
  })));
const SummaryPage = lazy(() =>
  import("./pages/Workspace/SeasonPages").then((m) => ({
    default: m.SummaryPage,
  })));
const MeritsPage = lazy(() =>
  import("./pages/Workspace/MeritPages").then((m) => ({
    default: m.MeritsPage,
  })));
const MeritEntryPage = lazy(() => import("./pages/Workspace/MeritPages").then((m) => ({ default: m.MeritEntryPage })));
const SourcesPage = lazy(() =>
  import("./pages/Workspace/MeritPages").then((m) => ({
    default: m.SourcesPage,
  })));
const CorrectionsPage = lazy(() =>
  import("./pages/Workspace/MeritPages").then((m) => ({
    default: m.CorrectionsPage,
  })));
const ReportsPage = lazy(() =>
  import("./pages/Workspace/ReportPages").then((m) => ({
    default: m.ReportsPage,
  })));
const ReportPage = lazy(() =>
  import("./pages/Workspace/ReportPages").then((m) => ({
    default: m.ReportPage,
  })));
const ReportHistoryPage = lazy(() =>
  import("./pages/Workspace/ReportPages").then((m) => ({
    default: m.ReportHistoryPage,
  })));
const MeetingPage = lazy(() =>
  import("./pages/Workspace/ReportPages").then((m) => ({
    default: m.MeetingPage,
  })));
const LegacyMaterialRedirect = lazy(() => import("./pages/Workspace/LegacyMaterialRedirect").then(m => ({ default: m.LegacyMaterialRedirect })));
const GreetingPage = lazy(() => import("./pages/Greeting/Greeting").then(m => ({ default: m.GreetingPage })));
import { UserProvider } from "./utils/ctx";
import { retryTransient, workspaceQueryCache } from "./utils/api/invalidation";
import { workspaceStaleTime } from "./utils/routePrefetch";
import { ProtectedRoute } from "./pages/Wrappers/wrappers";
import { LegacyAdminRedirect } from "./pages/Admin/LegacyAdminRedirect";
const ProfilePage = lazy(() => import("./pages/ProfilePage/ProfilePage").then(m => ({ default: m.ProfilePage })));
const ProfileSettingsPage = lazy(() => import("./pages/ProfilePage/ProfileSettingsPage").then(m => ({ default: m.ProfileSettingsPage })));
const KkrTemplatesPage = lazy(() => import("./pages/Workspace/SeasonPages").then(module => ({ default: module.KkrTemplatesPage })));
const MemberProfilePage = lazy(() => import("./pages/Workspace/MemberProfilePage").then((m) => ({ default: m.MemberProfilePage })));
const ProfileEditPage = lazy(() => import("./pages/ProfileEditPage/ProfileEditPage").then(m => ({ default: m.ProfileEditPage })));
const Pilot = lazy(() => import("./pages/Pgas/Pilot").then(m => ({ default: m.Pilot })));
const PgasPage = lazy(() => import("./pages/Pgas/PgasPage").then(m => ({ default: m.PgasPage })));
const AdminPanel = lazy(() => import("./pages/Admin/AdminPage").then(m => ({ default: m.default })));
const NotFoundPage = lazy(() => import("./pages/fallback/NotFoundPage").then(m => ({ default: m.default })));
const SupportPage = lazy(() => import("./pages/Workspace/SupportPage").then(module => ({ default: module.SupportPage })));
const BroadcastsPage = lazy(() => import("./pages/Workspace/BroadcastPages").then(m => ({ default: m.BroadcastsPage })));
const BroadcastPage = lazy(() => import("./pages/Workspace/BroadcastPages").then(m => ({ default: m.BroadcastPage })));
const BotConsolePage = lazy(() => import("./pages/Workspace/BotConsolePage").then(m => ({ default: m.BotConsolePage })));
const queryClient = new QueryClient({
  queryCache: workspaceQueryCache(),
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: retryTransient, staleTime: workspaceStaleTime } },
});
function AppShell() {
  return (
    <UserProvider>
      <UnsavedChangesProvider>
        <FeedbackProvider>
        <Suspense fallback={<Loading />}>
          <Outlet />
        </Suspense>
        </FeedbackProvider>
      </UnsavedChangesProvider>
    </UserProvider>
  );
}
function MeritRoute() {
  const { session } = useSession();
  return createsMerits(session) || readsMerits(session) ? <Outlet /> : <DeniedPage title="Учёт выполненной работы">Раздел недоступен для вашей роли.</DeniedPage>;
}

prepareLoginAddress();
const router = createBrowserRouter(createRoutesFromElements(
  <Route element={<AppShell />} errorElement={<AppErrorPage />}>
                <Route path="/auth" element={<GreetingPage />} />
                <Route element={<ProtectedRoute />}>
                  <Route path="/" element={<WorkspaceLayout />}>
                    <Route index element={<DashboardPage />} />
                    <Route path="profile" element={<ProfilePage />} />
                    <Route path="profile/settings" element={<ProfileSettingsPage />} />
                    <Route path="support" element={<SupportPage />} />
                    <Route path="profile/edit" element={<ProfileEditPage />} />
                    <Route path="contacts" element={<DirectoryPage />} />
                    <Route path="contacts/:id" element={<MemberProfilePage />} />
                    <Route
                      path="contacts/former"
                      element={<FormerContactsPage />}
                    />
                    <Route
                      path="accounts/archive"
                      element={<LegacyAdminRedirect tab="accounts" />}
                    />
                    <Route
                      path="info"
                      element={<Navigate to="/contacts" replace />}
                    />
                    <Route path="guides" element={<Navigate to="/materials?kind=guide" replace />} />
                    <Route path="guides/:id" element={<LegacyMaterialRedirect />} />
                    <Route path="materials" element={<MaterialsPage />} />
                    <Route path="materials/new" element={<MaterialCreatePage />} />
                    <Route path="materials/:id" element={<MaterialPage />} />
                    <Route path="pgas/review/:id?" element={<Pilot review />} />
                    <Route path="pgas/collection/:id?" element={<Pilot />} />
                    <Route path="pgas" element={<PgasPage />} />
                    <Route path="docs/:id" element={<LegacyMaterialRedirect />} />
                    <Route path="docs/:id/edit" element={<LegacyMaterialRedirect />} />
                    <Route path="events" element={<EventsListPage />} />
                    <Route path="events/new" element={<EventCreatePage />} />
                    <Route path="events/:id/kkr" element={<EventKkrPage kind="event" />} />
                    <Route path="events/:id/edit" element={<EventEditPage />} />
                    <Route path="events/:id" element={<EventPage />} />
                    <Route path="events/:id/subevents/new" element={<SubeventCreatePage />} />
                    <Route path="subevents/:id" element={<SubeventPage />} />
                    <Route path="subevents/:id/kkr" element={<EventKkrPage kind="subevent" />} />
                    <Route path="subevents/:id/edit" element={<SubeventEditPage />} />
                    <Route path="leadership" element={<LegacyAdminRedirect tab="leadership" fallback="/blocks" />} />
                    <Route path="tasks" element={<TasksListPage />} />
                    <Route
                      path="tasks/unresolved" caseSensitive
                      element={<UnresolvedPage />}
                    />
                    <Route path="tasks/queues" caseSensitive element={<TaskQueuesPage />} />
                    <Route path="tasks/queues/:id" element={<TaskQueuePage />} />
                    <Route path="tasks/new" caseSensitive element={<TrackerTaskCreatePage />} />
                    <Route path="tasks/:id" element={<TrackerAddressPage />} />
                    <Route path="reports" element={<ReportsPage />} />
                    <Route
                      path="reports/history"
                      element={<ReportHistoryPage />}
                    />
                    <Route path="reports/:id" element={<ReportPage />} />
                    <Route
                      path="meetings/:kind/:id"
                      element={<MeetingPage />}
                    />
                    <Route path="seasons" element={<SeasonsPage />} />
                    <Route path="seasons/new" element={<SeasonCreatePage />} />
                    <Route path="seasons/templates" element={<KkrTemplatesPage />} />
                    <Route path="seasons/:id" element={<SeasonPage />} />
                    <Route
                      path="seasons/:id/summary"
                      element={<SummaryPage />}
                    />
                    <Route element={<MeritRoute />}>
                      <Route path="seasons/:id/merits" element={<MeritsPage />} />
                      <Route path="merits" element={<MeritEntryPage />} />
                    </Route>
                    <Route
                      path="seasons/:id/sources"
                      element={<SourcesPage />}
                    />
                    <Route
                      path="seasons/:id/corrections"
                      element={<CorrectionsPage />}
                    />
                    <Route path="calendar" element={<CalendarPage />} />
                    <Route
                      path="notifications"
                      element={<NotificationsPage />}
                    />
                    <Route path="blocks" element={<BlocksPage />} />
                    <Route
                      path="blocks/requests"
                      element={<BlockRequestsPage />}
                    />
                    <Route path="blocks/:id" element={<BlockPage />} />
                    <Route path="blocks/:id/kkr" element={<BlockKkrPage />} />
                    <Route
                      path="registrations"
                      element={<LegacyAdminRedirect tab="registrations" />}
                    />
                    {/* Each tab checks its own right (АВ-34). */}
                    <Route path="admin" element={<AdminPanel />} />
                    <Route path="admin/:tab" element={<AdminPanel />} />
                    {/* Broadcasts through the bot (BOT_API.md, stage 4); the bell opens a broadcast for everyone. */}
                    <Route path="broadcasts" element={<BroadcastsPage />} />
                    <Route path="broadcasts/:id" element={<BroadcastPage />} />
                    {/* The bot console (BOT_API.md, stage 5): the IT block master and the maintainers. */}
                    <Route path="bot" element={<BotConsolePage />} />
                  </Route>
                </Route>
                <Route path="*" element={<NotFoundPage />} />
  </Route>,
));
function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
export default App;
