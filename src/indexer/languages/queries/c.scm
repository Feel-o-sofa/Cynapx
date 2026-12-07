(function_definition 
    declarator: (function_declarator 
        declarator: (identifier) @function.name
        parameters: (parameter_list) @function.params
    )
) @function.def
; `struct node;` and `struct node *next;` name a struct without defining it.
(struct_specifier name: (type_identifier) @class.name body: (_)) @class.def
(enum_specifier name: (type_identifier) @class.name body: (_)) @class.def
(call_expression function: (identifier) @call.name) @call.expr
(preproc_include path: [(string_literal) (system_lib_string)] @import.name) @import.def
