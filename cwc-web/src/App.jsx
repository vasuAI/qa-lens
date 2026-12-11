import { useEffect, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useNavigate } from "react-router-dom";
import { isSignedIn, signIn, signOut } from "./auth.js";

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
        <span className="muted">Daily Catholic faith-based cycle logs</span>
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
        <p>Daily Catholic faith-based cycle logs, period predictions, and education for your cycle.</p>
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
        <p className="muted">Please Log in to continue.</p>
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
        <p className="muted">Your cycle, education, and period predictions for today.</p>
        <div className="stack" style={{ marginTop: 16 }}>
          <section className="card peach">
            <div className="row">
              <h2>Cycle day 14</h2>
              <span className="pill">Fertile window</span>
            </div>
            <p className="muted">The fertile window is the period during which pregnancy is possible. It includes the days leading up to ovulation and the day of ovulation.</p>
          </section>
          <section className="card">
            <h2>Period predictions</h2>
            <p className="muted">A menstrual period commonly lasts between 2 and 7 days. Your next period is predicted in 14 days.</p>
            <Link to="/predictions">Open period predictions</Link>
          </section>
          <section className="card blush">
            <h2>Education</h2>
            <p className="muted">Urinary Hormone Analysis and cycle education for today.</p>
            <Link to="/education">Open education</Link>
          </section>
        </div>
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
        <div className="stack" style={{ marginTop: 16 }}>
          <article className="card">
            <h2>Urinary Hormone Analysis</h2>
            <p className="muted">Estrogen and luteinizing hormone readings help mark the fertile window.</p>
          </article>
          <article className="card lilac">
            <h2>The fertile window</h2>
            <p className="muted">The fertile window is the period during which pregnancy is possible. It includes the days leading up to ovulation and the day of ovulation.</p>
          </article>
          <article className="card">
            <h2>Period length</h2>
            <p className="muted">A menstrual period commonly lasts between 2 and 7 days. Duration can vary from person to person.</p>
          </article>
        </div>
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
        <div className="stack" style={{ marginTop: 16 }}>
          <section className="card peach">
            <h2>Next period</h2>
            <p className="muted">Predicted in 14 days. A menstrual period commonly lasts between 2 and 7 days.</p>
          </section>
          <section className="card">
            <h2>Ovulation</h2>
            <p className="muted">The fertile window includes the days leading up to ovulation and the day of ovulation.</p>
          </section>
          <Link to="/home">Back to Home</Link>
        </div>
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
        <p className="muted">Catholic Community near you.</p>
        <div className="stack" style={{ marginTop: 16 }}>
          <article className="card">
            <h2>Pastors</h2>
            <p className="muted">Find a pastor in your parish.</p>
          </article>
          <article className="card blush">
            <h2>Parishes</h2>
            <p className="muted">Local parish name is shown after you join a community.</p>
          </article>
        </div>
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
        <div className="stack" style={{ marginTop: 16 }}>
          <section className="card">
            <h2>Current cycle</h2>
            <p className="muted">Day 14 of 28. Bleeding usually lasts between 2 and 7 days.</p>
          </section>
          <section className="card lilac">
            <h2>Logs</h2>
            <p className="muted">Daily Catholic faith-based cycle logs for hormones, bleeding, and symptoms.</p>
          </section>
        </div>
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
        <div className="stack" style={{ marginTop: 16 }}>
          <section className="card">
            <h2>Personal info</h2>
            <p className="muted">devang.singh8@appinventiv.com</p>
          </section>
          <Link className="card" to="/help">Help &amp; Support</Link>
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
        </div>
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
        <div className="card" style={{ marginTop: 16 }}>
          <p>Please describe your issue before sending it to support. This page lists common answers about cycle logs, period predictions, and education.</p>
        </div>
        <p style={{ marginTop: 12 }}><Link to="/profile">Back to Profile</Link></p>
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
