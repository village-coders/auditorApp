import React, { createContext, useState, useEffect } from 'react';
import { logoutApi } from '../api/auth';
import { clearApiCache } from '../api/client';
import { getSocket, disconnectSocket } from '../lib/socket';

export const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('user')) || null;
    } catch {
      return null;
    }
  });
  const [token, setToken] = useState(() => localStorage.getItem('token') || null);

  useEffect(() => {
    if (user && token) {
      getSocket(token);
    } else {
      disconnectSocket();
    }
  }, [user, token]);

  useEffect(() => {
    const handleAuthError = () => {
      disconnectSocket();
      setUser(null);
      setToken(null);
    };
    window.addEventListener('auth-error', handleAuthError);
    return () => window.removeEventListener('auth-error', handleAuthError);
  }, []);

  const handleLogin = (userData, tokenData) => {
    localStorage.setItem('user', JSON.stringify(userData));
    localStorage.setItem('token', tokenData);
    setUser(userData);
    setToken(tokenData);
    getSocket(tokenData);
  };

  const handleLogout = async () => {
    await logoutApi();
    disconnectSocket();
    clearApiCache();
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    setUser(null);
    setToken(null);
  };

  return (
    <AuthContext.Provider value={{ user, token, login: handleLogin, logout: handleLogout }}>
      {children}
    </AuthContext.Provider>
  );
};
