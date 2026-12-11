import React, { useState } from 'react';
import axios from 'axios';

export default function EmployeeForm() {
  const [errors, setErrors] = useState({});

  const saveEmployee = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);

    const payload = {
      employeeName: form.get('employeeName'),
      email: form.get('email'),
      department: form.get('department'),
      hireDate: form.get('hireDate'),
    };

    if (!payload.employeeName) {
      setErrors({ employeeName: 'Employee name is required' });
      return;
    }

    if (!payload.email.includes('@')) {
      setErrors({ email: 'Invalid email address' });
      return;
    }

    await axios.post('/api/employees', payload);
  };

  return (
    <form onSubmit={saveEmployee} name="employeeForm">
      <h1>Add Employee</h1>

      <label htmlFor="employeeName">Employee Name</label>
      <input
        id="employeeName"
        name="employeeName"
        type="text"
        maxLength={100}
        required
        data-testid="employee-name-input"
      />

      <label htmlFor="email">Work Email</label>
      <input id="email" name="email" type="email" maxLength={150} required />

      <label htmlFor="department">Department</label>
      <select id="department" name="department">
        <option value="engineering">Engineering</option>
        <option value="finance">Finance</option>
      </select>

      <label htmlFor="hireDate">Hire Date</label>
      <input id="hireDate" name="hireDate" type="date" />

      <button type="submit" data-testid="save-employee">
        Save Employee
      </button>
    </form>
  );
}
