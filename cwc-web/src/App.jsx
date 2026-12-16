import { useEffect, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useNavigate } from "react-router-dom";
import { isSignedIn, signIn, signOut } from "./auth.js";
import { COPY } from "./copy.js";

function useTitle(title) {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

function Shell({ children, signedIn }) {
  return (
    <div className="shell">
      <header className="top">
        <span className="brand">CWC</span>
      </header>
      {children}
      {signedIn && (
        <nav className="tabs" aria-label="Main">
          <NavLink to="/home" className={({ isActive }) => (isActive ? "active" : "")}>Home</NavLink>
          <NavLink to="/education" className={({ isActive }) => (isActive ? "active" : "")}>Education</NavLink>
          <NavLink to="/community" className={({ isActive }) => (isActive ? "active" : "")}>Community</NavLink>
          <NavLink to="/cycles" className={({ isActive }) => (isActive ? "active" : "")}>Cycles</NavLink>
          <NavLink to="/profile" className={({ isActive }) => (isActive ? "active" : "")}>Profile</NavLink>
        </nav>
      )}
    </div>
  );
}

function Lines({ items }) {
  return (
    <div className="stack">
      {items.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

function Guard({ children }) {
  if (!isSignedIn()) return <Navigate to="/login" replace />;
  return children;
}

function Welcome() {
  useTitle("CWC");
  return (
    <Shell>
      <div className="hero stack">
        <h1>Welcome</h1>
        <Lines items={COPY.welcome} />
        <Link className="btn" to="/login">Get Started</Link>
      </div>
    </Shell>
  );
}

function Login() {
  useTitle("Log in · CWC");
  const navigate = useNavigate();
  const [error, setError] = useState("");
  if (isSignedIn()) return <Navigate to="/home" replace />;

  function onSubmit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const email = String(data.get("email") || "");
    const password = String(data.get("password") || "");
    if (!email.includes("@")) {
      setError("Please enter a valid email address.");
      return;
    }
    if (!signIn(email, password)) {
      setError("The email or password is wrong.");
      return;
    }
    navigate("/home");
  }

  return (
    <Shell>
      <div className="stack">
        <h1>Log in</h1>
        <Lines items={COPY.login} />
        <form method="post" className="stack" onSubmit={onSubmit}>
          {error && <p className="error" role="alert">{error}</p>}
          <label>
            Email
            <input id="email" name="email" type="email" autoComplete="username" required placeholder="Email" />
          </label>
          <label>
            Password
            <input id="password" name="password" type="password" autoComplete="current-password" required placeholder="Password" />
          </label>
          <button className="btn" type="submit">Log in</button>
        </form>
      </div>
    </Shell>
  );
}

function Home() {
  useTitle("Home · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Home</h1>
        <Lines items={COPY.home} />
        <Link to="/predictions">Period predictions</Link>
      </Shell>
    </Guard>
  );
}

function Education() {
  useTitle("Education · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Education</h1>
        <Lines items={COPY.education} />
      </Shell>
    </Guard>
  );
}

function Predictions() {
  useTitle("Period predictions · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Period predictions</h1>
        <Lines items={COPY.predictions} />
      </Shell>
    </Guard>
  );
}

function Community() {
  useTitle("Community · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Community</h1>
        <Lines items={COPY.community} />
      </Shell>
    </Guard>
  );
}

function Cycles() {
  useTitle("Cycles · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Cycles</h1>
        <Lines items={COPY.cycles} />
      </Shell>
    </Guard>
  );
}

function Profile() {
  useTitle("Profile · CWC");
  const navigate = useNavigate();
  return (
    <Guard>
      <Shell signedIn>
        <h1>Profile</h1>
        <Lines items={COPY.profile} />
        <Link to="/help">Help &amp; Support</Link>
          <button
            className="btn ghost"
            type="button"
            onClick={() => {
              signOut();
              navigate("/");
            }}
          >
            Log out
          </button>
      </Shell>
    </Guard>
  );
}

function Help() {
  useTitle("Help & Support · CWC");
  return (
    <Guard>
      <Shell signedIn>
        <h1>Help &amp; Support</h1>
        <Lines items={COPY.help} />
      </Shell>
    </Guard>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Welcome />} />
      <Route path="/login" element={<Login />} />
      <Route path="/home" element={<Home />} />
      <Route path="/education" element={<Education />} />
      <Route path="/predictions" element={<Predictions />} />
      <Route path="/community" element={<Community />} />
      <Route path="/cycles" element={<Cycles />} />
      <Route path="/profile" element={<Profile />} />
      <Route path="/help" element={<Help />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
