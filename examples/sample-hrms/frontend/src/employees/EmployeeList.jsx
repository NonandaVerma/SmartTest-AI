import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';

export default function EmployeeList() {
  const [employees, setEmployees] = useState([]);
  const navigate = useNavigate();

  const loadEmployees = async () => {
    const response = await axios.get('/api/employees');
    setEmployees(response.data);
  };

  const deleteEmployee = async (id) => {
    await axios.delete(`/api/employees/${id}`);
    await loadEmployees();
  };

  useEffect(() => {
    loadEmployees();
  }, []);

  return (
    <div>
      <h1>Employees</h1>

      <input name="search" type="search" placeholder="Search employees" />

      <button onClick={() => navigate('/employees/new')} data-testid="add-employee">
        Add Employee
      </button>

      <table data-testid="employee-table">
        <tbody>
          {employees.map((employee) => (
            <tr key={employee.id}>
              <td>{employee.employeeName}</td>
              <td>
                <button onClick={() => deleteEmployee(employee.id)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
