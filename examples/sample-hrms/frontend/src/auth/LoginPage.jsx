import React from 'react';
import axios from 'axios';

export default function LoginPage() {
  const submitLogin = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);

    await axios.post('/api/auth/login', {
      username: form.get('username'),
      password: form.get('password'),
    });
  };

  return (
    <form onSubmit={submitLogin} name="loginForm">
      <h1>Sign in</h1>

      <label htmlFor="username">Username</label>
      <input id="username" name="username" type="text" required />

      <label htmlFor="password">Password</label>
      <input id="password" name="password" type="password" required minLength={8} />

      <button type="submit">Sign in</button>
    </form>
  );
}
