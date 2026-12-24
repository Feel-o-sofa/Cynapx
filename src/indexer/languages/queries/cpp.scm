(function_definition 
    type: (_)? @function.return
    declarator: (function_declarator 
        declarator: (_) @function.name
        parameters: (parameter_list) @function.params
    )
) @function.def
; `Client* make()`, `Client& get()`: the declarator is wrapped.
(function_definition
    type: (_)? @function.return
    declarator: (pointer_declarator declarator: (function_declarator
        declarator: (_) @function.name
        parameters: (parameter_list) @function.params))
) @function.def
(function_definition
    type: (_)? @function.return
    declarator: (reference_declarator (function_declarator
        declarator: (_) @function.name
        parameters: (parameter_list) @function.params))
) @function.def
; A pure virtual method has no definition: its declaration is the call target.
(field_declaration
    declarator: (function_declarator
        declarator: (field_identifier) @function.name
        parameters: (parameter_list) @function.params)
    default_value: (number_literal) @_pure
    (#eq? @_pure "0")
) @function.def
; A forward declaration `class Options;` has no body and is not a definition.
(class_specifier name: (type_identifier) @class.name body: (_)) @class.def
(struct_specifier name: (type_identifier) @class.name body: (_)) @class.def

(base_class_clause [(type_identifier) (qualified_identifier) (template_type)] @relation.inherits)

(namespace_definition name: (_) @module.name) @module.def
(call_expression function: (_) @call.name) @call.expr
(preproc_include path: (_) @import.name)
(new_expression type: (_) @new.name) @new.expr
