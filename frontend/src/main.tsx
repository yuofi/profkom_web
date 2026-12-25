import { practiceMode } from './utils/demoData'
import { practiceURL } from './utils/guideResume'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// import './index.css'
import App from './App.tsx'
import { startDevelopmentMocks } from './mocks/bootstrap'
import { preloadRouteCode } from './utils/routePrefetch'

// Training uses the same routes as the workspace. A refresh on a synthetic
// task must re-enter the isolated document before starting the actual app.
const resume = !practiceMode && practiceURL(history.state?.profkomPractice)
if (resume) {
  location.replace(resume)
} else {
  // The code of the opened page loads while the session is checked, not after it (PF-04).
  // Only code: its data waits for the confirmed session. Code removed by a deploy is
  // reloaded by the page's error boundary when the page is really opened, not by an early
  // or idle preload (GL-01).
  preloadRouteCode(window.location.pathname)

  void startDevelopmentMocks().then(() => createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ))
}
