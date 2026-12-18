import { Toast } from './components/ui/Toast';
import { AppProvider, useApp } from './context/AppContext';
import { VideoRoomPage } from './pages/VideoRoomPage';
import { WelcomePage } from './pages/WelcomePage';

function AppRouter() {
  const { route, ageConfirmed } = useApp();

  if (!ageConfirmed || route === 'welcome') {
    return <WelcomePage />;
  }

  return <VideoRoomPage />;
}

export default function App() {
  return (
    <AppProvider>
      <AppRouter />
      <Toast />
    </AppProvider>
  );
}
