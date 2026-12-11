component singleton {

    property name="employeeGateway" inject="model.employees.EmployeeGateway";

    public struct function createEmployee(
        required string employeeName,
        required string email,
                 string department = "",
                 string hireDate   = ""
    ) {
        if ( !len( trim( arguments.employeeName ) ) ) {
            throw( message = "Employee name is required" );
        }

        if ( len( arguments.employeeName ) gt 100 ) {
            throw( message = "Employee name cannot exceed 100 characters" );
        }

        if ( !find( "@", arguments.email ) ) {
            throw( message = "Invalid email address" );
        }

        if ( employeeGateway.emailExists( arguments.email ) ) {
            throw( message = "An employee with this email already exists" );
        }

        return employeeGateway.insertEmployee( argumentCollection = arguments );
    }

    public array function listEmployees() {
        return employeeGateway.selectAll();
    }

    public void function deleteEmployee( required numeric id ) {
        employeeGateway.deleteById( arguments.id );
    }

}
