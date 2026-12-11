component singleton {

    public array function selectAll() {
        var result = queryExecute( "SELECT id, employee_name, email, department FROM employees ORDER BY employee_name" );
        return result.reduce( ( acc, row ) => acc.append( row ), [] );
    }

    public struct function insertEmployee(
        required string employeeName,
        required string email,
                 string department = "",
                 string hireDate   = ""
    ) {
        queryExecute(
            "INSERT INTO employees (employee_name, email, department, hire_date) VALUES (?, ?, ?, ?)",
            [ arguments.employeeName, arguments.email, arguments.department, arguments.hireDate ]
        );

        return { "employeeName" : arguments.employeeName, "email" : arguments.email };
    }

    public boolean function emailExists( required string email ) {
        var result = queryExecute( "SELECT COUNT(*) AS total FROM employees WHERE email = ?", [ arguments.email ] );
        return result.total gt 0;
    }

    public void function deleteById( required numeric id ) {
        queryExecute( "DELETE FROM employees WHERE id = ?", [ arguments.id ] );
    }

}
