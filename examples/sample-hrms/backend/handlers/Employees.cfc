component extends="coldbox.system.EventHandler" {

    property name="employeeService" inject="model.employees.EmployeeService";

    /**
     * GET /employees
     */
    function index( event, rc, prc ) {
        if ( !isLoggedIn() ) {
            relocate( "login" );
        }

        prc.employees = employeeService.listEmployees();
        event.renderData( data = prc.employees, type = "json" );
    }

    /**
     * POST /employees
     */
    function create( event, rc, prc ) {
        if ( !isLoggedIn() ) {
            throw( message = "Authentication required" );
        }

        var employee = employeeService.createEmployee(
            employeeName = rc.employeeName ?: "",
            email        = rc.email ?: "",
            department   = rc.department ?: "",
            hireDate     = rc.hireDate ?: ""
        );

        event.renderData( data = employee, type = "json", statusCode = 201 );
    }

    /**
     * DELETE /employees/:id
     */
    function remove( event, rc, prc ) {
        if ( !hasPermission( "employee.delete" ) ) {
            throw( message = "You do not have permission to delete employees" );
        }

        employeeService.deleteEmployee( id = rc.id );
        event.renderData( data = { "deleted" : true }, type = "json" );
    }

}
