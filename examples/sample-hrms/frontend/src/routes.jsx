import React from 'react';
import EmployeeList from './employees/EmployeeList';
import EmployeeForm from './employees/EmployeeForm';
import LoginPage from './auth/LoginPage';

export const routes = [
  { path: '/login', element: <LoginPage /> },
  { path: '/employees', element: <EmployeeList /> },
  { path: '/employees/new', element: <EmployeeForm /> },
];
